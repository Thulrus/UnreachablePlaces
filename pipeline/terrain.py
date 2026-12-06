"""Elevation (Copernicus GLO-90) and land cover (ESA WorldCover 2021) on a state grid."""
from __future__ import annotations

import math
import os
import subprocess
import tempfile
import warnings
from functools import lru_cache
from pathlib import Path

import numpy as np
import rasterio

from . import config
from .download import fetch, _session
from .states import StateGrid

GDAL_ENV = {
    **os.environ,
    "GDAL_DISABLE_READDIR_ON_OPEN": "EMPTY_DIR",
    "CPL_VSIL_CURL_ALLOWED_EXTENSIONS": ".tif",
    "GDAL_HTTP_MAX_RETRY": "6",
    "GDAL_HTTP_RETRY_DELAY": "3",
    "GDAL_CACHEMAX": "1024",
    "VSI_CACHE": "TRUE",
}


def _lon_iter(lon0: float, lon1: float, step: int):
    """Integer lower-left longitudes covering [lon0, lon1] on a `step` grid, wrapped to [-180,180)."""
    start = math.floor(lon0 / step) * step
    lon = start
    while lon < lon1:
        yield ((lon + 180) % 360) - 180
        lon += step


def _lat_iter(lat0: float, lat1: float, step: int):
    lat = math.floor(lat0 / step) * step
    while lat < lat1:
        yield lat
        lat += step


@lru_cache(maxsize=1)
def _dem_tiles() -> set[str]:
    path = fetch(config.COP_DEM_LIST, "dem/tileList.txt")
    return set(path.read_text().split())


def _dem_name(lat: int, lon: int) -> str:
    ns = "N" if lat >= 0 else "S"
    ew = "E" if lon >= 0 else "W"
    return f"Copernicus_DSM_COG_30_{ns}{abs(lat):02d}_00_{ew}{abs(lon):03d}_00_DEM"


@lru_cache(maxsize=1)
def _worldcover_tiles() -> set[str]:
    cache = config.CACHE / "worldcover" / "tiles.txt"
    if cache.exists():
        return set(cache.read_text().split())
    import re
    names, token = [], None
    while True:
        params = {"list-type": "2", "prefix": "v200/2021/map/", "max-keys": "1000"}
        if token:
            params["continuation-token"] = token
        r = _session.get(config.WORLDCOVER_BUCKET + "/", params=params, timeout=60)
        r.raise_for_status()
        names += re.findall(r"ESA_WorldCover_10m_2021_v200_([NS]\d\d[EW]\d\d\d)_Map\.tif", r.text)
        m = re.search(r"<NextContinuationToken>([^<]+)</NextContinuationToken>", r.text)
        if not m:
            break
        token = m.group(1)
    cache.parent.mkdir(parents=True, exist_ok=True)
    cache.write_text("\n".join(sorted(set(names))))
    return set(names)


def _wc_name(lat: int, lon: int) -> str:
    return f"{'N' if lat >= 0 else 'S'}{abs(lat):02d}{'E' if lon >= 0 else 'W'}{abs(lon):03d}"


def _warp(sources: list[str], dst: Path, grid_transform, width, height, crs, resampling,
          dtype, nodata, extra=()):
    x0, y1 = grid_transform * (0, 0)
    x1, y0 = grid_transform * (width, height)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        proj4 = crs.to_proj4()
    args = ["-overwrite", "-t_srs", proj4, "-te", str(x0), str(y0), str(x1), str(y1),
            "-ts", str(width), str(height), "-r", resampling, "-ot", dtype,
            "-dstnodata", str(nodata), "-multi", "-wo", "NUM_THREADS=4",
            "-co", "COMPRESS=DEFLATE", "-co", "TILED=YES", "-co", "BIGTIFF=IF_SAFER",
            *extra, *sources, str(dst)]
    with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False) as f:
        f.write("\n".join(f'"{a}"' if " " in a else a for a in args))
        optfile = f.name
    try:
        subprocess.run(["gdalwarp", "-q", "--optfile", optfile], check=True, env=GDAL_ENV)
    finally:
        os.unlink(optfile)


def dem(g: StateGrid, workdir: Path) -> np.ndarray:
    """Elevation (m, float32) on the fine grid; ocean / missing = 0."""
    out = workdir / "dem_fine.tif"
    if not out.exists():
        lon0, lat0, lon1, lat1 = g.bounds_ll()
        tiles = _dem_tiles()
        paths = []
        for lat in _lat_iter(lat0, lat1, 1):
            for lon in _lon_iter(lon0, lon1, 1):
                name = _dem_name(lat, lon)
                if name in tiles:
                    p = fetch(config.COP_DEM_TILE.format(name=name), f"dem/{name}.tif")
                    paths.append(str(p))
        print(f"  DEM: {len(paths)} Copernicus tiles", flush=True)
        ft, fw, fh = g.fine()
        _warp(paths, out, ft, fw, fh, g.crs, "bilinear", "Float32", -32768)
    with rasterio.open(out) as src:
        z = src.read(1)
    z[z <= -1000] = 0
    return z


def landcover(g: StateGrid, workdir: Path) -> np.ndarray:
    """ESA WorldCover class (uint8) on the coarse grid by majority; 0 = no data (ocean)."""
    out = workdir / "landcover.tif"
    if not out.exists():
        lon0, lat0, lon1, lat1 = g.bounds_ll()
        tiles = _worldcover_tiles()
        srcs = []
        for lat in _lat_iter(lat0, lat1, 3):
            for lon in _lon_iter(lon0, lon1, 3):
                t = _wc_name(lat, lon)
                if t in tiles:
                    srcs.append("/vsicurl/" + config.WORLDCOVER_TILE.format(tile=t))
        print(f"  Land cover: {len(srcs)} WorldCover tiles", flush=True)
        # overview level: 0=20m 1=40m 2=80m 3=160m -> pick ~1/3 of the cell size
        ovr = int(round(math.log2(g.res / 3 / 10)))
        ovr = max(0, min(ovr, 5)) - 1
        _warp(srcs, out, g.transform, g.width, g.height, g.crs, "mode", "Byte", 0,
              extra=("-ovr", str(ovr)))
    with rasterio.open(out) as src:
        return src.read(1)


# ------------------------------------------------------------------ derived surfaces
def tobler(s):
    """Tobler's hiking function (km/h) for slope s = dz/dx (signed, uphill positive)."""
    return config.TOBLER_MAX_KMH * np.exp(-3.5 * np.abs(s + 0.05))


def _pace_sym(s):
    """Mean of uphill and downhill pace (h/km) for an unsigned slope magnitude."""
    return 0.5 * (1.0 / tobler(s) + 1.0 / tobler(-s))


def coarse_and_ruggedness(z_fine: np.ndarray, res: float) -> tuple[np.ndarray, np.ndarray]:
    """Block-mean elevation on the coarse grid, and a ruggedness multiplier >= 1.

    Ruggedness = mean sub-cell walking pace (from fine-grid slopes) divided by the pace
    implied by the coarse-grid slope: it restores the steepness lost by averaging.
    """
    f = config.FINE_FACTOR
    h, w = z_fine.shape[0] // f, z_fine.shape[1] // f
    zf = z_fine[: h * f, : w * f]
    fres = res / f
    zc = zf.reshape(h, f, w, f).mean(axis=(1, 3), dtype=np.float64).astype(np.float32)
    cy, cx = np.gradient(zc, res)
    pace_coarse = _pace_sym(np.hypot(cx, cy)).astype(np.float32)
    del cx, cy
    pace_fine = np.empty((h, w), np.float32)
    step = 128                                   # coarse rows per strip (bounds memory)
    for r0 in range(0, h, step):
        r1 = min(r0 + step, h)
        a, b = max(r0 * f - 1, 0), min(r1 * f + 1, h * f)     # one fine row of context
        blk = zf[a:b].astype(np.float32)
        gy, gx = np.gradient(blk, fres)
        s = np.hypot(gx, gy)[r0 * f - a: r0 * f - a + (r1 - r0) * f]
        pace_fine[r0:r1] = _pace_sym(s).reshape(r1 - r0, f, w, f).mean(axis=(1, 3))
    rug = np.clip(pace_fine / pace_coarse, 1.0, config.RUGGEDNESS_MAX).astype(np.float32)
    return zc, rug


def landcover_factor(lc: np.ndarray) -> np.ndarray:
    lut = np.full(256, config.LANDCOVER_DEFAULT, dtype=np.float32)
    for code, (_, v) in config.LANDCOVER.items():
        lut[code] = v
    lut[0] = 0.0            # no data = ocean
    return lut[lc]
