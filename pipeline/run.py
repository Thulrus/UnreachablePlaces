"""Run the pipeline for one or more states.

    python -m pipeline.run UT WY        # specific states
    python -m pipeline.run --all        # everything
    python -m pipeline.run --index      # rebuild the national index only
"""
from __future__ import annotations

import argparse
import json
import math
import shutil
import subprocess
import time
import traceback
from datetime import datetime, timezone

import numpy as np
import rasterio
from rasterio.features import rasterize
from scipy import ndimage
from scipy.spatial import cKDTree

from . import config, osm, terrain
from .annotate import annotate_point
from .dijkstra import LENGTHS, NEIGHBOURS, backtrack, rasterize_lines, travel_time
from .states import StateGrid, all_states, geofabrik_slug, neighbours, project, state_grid


def log(msg):
    print(f"[{datetime.now():%H:%M:%S}] {msg}", flush=True)


# ------------------------------------------------------------------ inputs
def load_network(g: StateGrid, codes: list[str]):
    """Rasterise roads/tracks/trails from this and neighbouring states; collect towns + features."""
    cls = np.zeros(g.shape, dtype=np.uint8)
    t = g.to_proj()
    x0, y0, x1, y1 = g.bounds_proj()
    segs = []         # projected road/track segments near the state for exact refinement
    towns, feats = [], []
    for c in codes:
        d = osm.extract(geofabrik_slug(all_states().loc[c].NAME))
        if len(d["lines_cls"]):
            xs, ys = t.transform(d["lines_xy"][:, 0], d["lines_xy"][:, 1])
            xy = np.column_stack([xs, ys])
            rasterize_lines(xy, d["lines_off"], d["lines_cls"], cls, x0, y1, g.res, g.res / 3)
            # segments of roads + tracks, as float32 offsets from the grid origin
            off = d["lines_off"]
            seg_cls = np.repeat(d["lines_cls"], np.diff(off))
            a = np.ones(len(xy), dtype=bool)
            a[off[1:] - 1] = False                      # last vertex of each way starts no segment
            a &= seg_cls <= config.TRACK
            idx = np.nonzero(a)[0]
            ax, ay, bx, by = xy[idx, 0], xy[idx, 1], xy[idx + 1, 0], xy[idx + 1, 1]
            keep = (np.maximum(ax, bx) >= x0) & (np.minimum(ax, bx) <= x1) & \
                   (np.maximum(ay, by) >= y0) & (np.minimum(ay, by) <= y1)
            segs.append(np.column_stack([ax[keep] - x0, ay[keep] - y0, bx[keep] - x0,
                                         by[keep] - y0, seg_cls[idx][keep]]).astype(np.float32))
        for key_xy, key_name, extra, sink in (("towns_xy", "towns_name", "towns_pop", towns),
                                              ("feat_xy", "feat_name", "feat_kind", feats)):
            if len(d[key_xy]) == 0:
                continue
            px, py = t.transform(d[key_xy][:, 0], d[key_xy][:, 1])
            names = json.loads(str(d[key_name]))
            ex = d[extra] if extra == "towns_pop" else json.loads(str(d[extra]))
            for i in np.nonzero((px >= x0) & (px <= x1) & (py >= y0) & (py <= y1))[0]:
                sink.append((px[i], py[i], names[i], ex[i]))
    segs = np.concatenate(segs) if segs else np.zeros((0, 5), np.float32)
    return cls, segs, towns, feats


def masks(g: StateGrid, codes: list[str]):
    t = g.to_proj()
    def proj(geom):
        return project(geom, t)
    states = all_states()
    us = rasterize([(proj(states.loc[c].geometry), 1) for c in codes], out_shape=g.shape,
                   transform=g.transform, dtype=np.uint8).astype(bool)
    own = rasterize([(g.geom_proj(), 1)], out_shape=g.shape, transform=g.transform,
                    dtype=np.uint8).astype(bool)
    return us, own


# ------------------------------------------------------------------ analysis helpers
def top_points(values: np.ndarray, valid: np.ndarray, n: int, sep_cells: float):
    v = np.where(valid & np.isfinite(values), values, -np.inf).ravel()
    order = np.argsort(v)[::-1]
    w = values.shape[1]
    picks = []
    for i in order:
        if not np.isfinite(v[i]) or v[i] <= 0:
            break
        r, c = divmod(int(i), w)
        if all((r - pr) ** 2 + (c - pc) ** 2 >= sep_cells ** 2 for pr, pc in picks):
            picks.append((r, c))
            if len(picks) == n:
                break
    return picks


def prune_isolated(mask: np.ndarray, res: float, min_km: float = config.MIN_NETWORK_KM) -> np.ndarray:
    """Drop road networks you cannot drive to: small connected clusters of road cells
    (e.g. village streets at the bottom of the Grand Canyon). Clusters touching the grid
    edge are kept, since they continue beyond it."""
    lab, n = ndimage.label(mask, structure=np.ones((3, 3), bool))
    if n == 0:
        return mask
    sizes = np.bincount(lab.ravel(), minlength=n + 1)
    keep = sizes * res / 1000 >= min_km
    edge = np.unique(np.concatenate([lab[0], lab[-1], lab[:, 0], lab[:, -1]]))
    keep[edge] = True
    keep[0] = False
    return keep[lab]


def seg_filter(segs: np.ndarray, net: np.ndarray, g: StateGrid) -> np.ndarray:
    """Keep segments whose midpoint lies on a kept network cell (or outside the grid)."""
    mx = (segs[:, 0] + segs[:, 2]) / 2
    my = (segs[:, 1] + segs[:, 3]) / 2
    c = np.floor(mx / g.res).astype(np.int64)
    r = g.height - 1 - np.floor(my / g.res).astype(np.int64)
    inside = (r >= 0) & (r < g.height) & (c >= 0) & (c < g.width)
    ok = ~inside
    ok[inside] = net[r[inside], c[inside]]
    return segs[ok]


def model_bands(cls, roads, tracks, mult, z, own) -> np.ndarray:
    """Inputs of the walking model, for recomputing custom regions in the browser.

    band 1: 0 outside the state, else 1 + 128 * network class + round(100 * speed factor)
            (class: 1-8 road, 9 track, 10 trail/walkable; speed factor 0 = impassable)
    band 2: elevation in metres (2 m steps) + 1000 (0 outside the state)
    Road cells dropped as isolated networks are re-labelled so the browser sees the same
    sources the pipeline used: kept only for the tracks network -> 9, otherwise -> 10.
    """
    c = cls.astype(np.int16)
    road = (c >= 1) & (c <= 8)
    c[road & ~roads & tracks] = config.TRACK
    c[road & ~roads & ~tracks] = config.TRAIL
    c[(c == config.TRACK) & ~tracks] = config.TRAIL
    speed = np.clip(np.round(mult * 20) * 5, 0, 100).astype(np.int16)     # 5% steps compress well
    b1 = np.where(own, 1 + 128 * c + speed, 0).astype(np.int16)
    b2 = np.where(own, np.clip(np.round(z / 2) * 2 + 1000, 1, 32000), 0).astype(np.int16)
    return np.stack([b1, b2])


def nearest_segment(segs: np.ndarray, px: float, py: float, radius: float):
    """Exact distance from (px, py) (grid-origin offsets) to the nearest segment within radius."""
    s = segs
    m = (np.minimum(s[:, 0], s[:, 2]) <= px + radius) & (np.maximum(s[:, 0], s[:, 2]) >= px - radius) & \
        (np.minimum(s[:, 1], s[:, 3]) <= py + radius) & (np.maximum(s[:, 1], s[:, 3]) >= py - radius)
    return s[m].astype(np.float64)


def seg_dist(s: np.ndarray, px, py):
    """Distances from points (px, py arrays) to all segments; returns (min dist, nearest xy)."""
    ax, ay, bx, by = s[:, 0], s[:, 1], s[:, 2], s[:, 3]
    dx, dy = bx - ax, by - ay
    L2 = np.maximum(dx * dx + dy * dy, 1e-9)
    px = np.atleast_1d(np.asarray(px, dtype=np.float64))
    py = np.atleast_1d(np.asarray(py, dtype=np.float64))
    D, QX, QY = (np.empty(len(px)) for _ in range(3))
    chunk = max(1, 4_000_000 // max(len(s), 1))
    for i in range(0, len(px), chunk):
        cx = px[i:i + chunk, None]
        cy = py[i:i + chunk, None]
        tt = np.clip(((cx - ax) * dx + (cy - ay) * dy) / L2, 0, 1)
        qx, qy = ax + tt * dx, ay + tt * dy
        d = np.hypot(cx - qx, cy - qy)
        j = np.argmin(d, axis=1)
        rows = np.arange(len(j))
        D[i:i + chunk], QX[i:i + chunk], QY[i:i + chunk] = d[rows, j], qx[rows, j], qy[rows, j]
    return D, QX, QY


def refine_distance(segs, max_cls, g: StateGrid, valid, r, c, approx):
    """Polish a raster maximum of distance-to-road into the exact vector optimum."""
    res = g.res
    x0, y0, x1, y1 = g.bounds_proj()
    px = (c + 0.5) * res
    py = (g.height - r - 0.5) * res
    s = segs[segs[:, 4] <= max_cls]
    near = nearest_segment(s, px, py, approx + 3 * res)
    if len(near) == 0:
        return None
    best = (px, py)
    for half, k in ((res * 2, 41), (res / 5, 21), (res / 50, 21)):
        gx, gy = np.meshgrid(np.linspace(best[0] - half, best[0] + half, k),
                             np.linspace(best[1] - half, best[1] + half, k))
        gx, gy = gx.ravel(), gy.ravel()
        cc = np.floor(gx / res).astype(int)
        rr = g.height - 1 - np.floor(gy / res).astype(int)
        inside = (rr >= 0) & (rr < g.height) & (cc >= 0) & (cc < g.width)
        ok = np.zeros(len(gx), bool)
        ok[inside] = valid[rr[inside], cc[inside]]
        if not ok.any():
            break
        d, _, _ = seg_dist(near, gx[ok], gy[ok])
        j = int(np.argmax(d))
        best = (gx[ok][j], gy[ok][j])
    d, qx, qy = seg_dist(near, [best[0]], [best[1]])
    return best[0] + x0, best[1] + y0, float(d[0]), qx[0] + x0, qy[0] + y0


# ------------------------------------------------------------------ export
def encode(values: np.ndarray, scale: float, valid: np.ndarray, unreachable: np.ndarray) -> np.ndarray:
    out = np.zeros(values.shape, dtype=np.uint16)
    v = np.where(np.isfinite(values), values, 0)
    out[valid] = np.clip(np.round(v[valid] / scale) + 1, 1, config.UNREACHABLE - 1).astype(np.uint16)
    out[valid & unreachable] = config.UNREACHABLE
    return out


def write_cog(arr: np.ndarray, g: StateGrid, crop, dest, workdir, overviews=True):
    """Write a (bands, h, w) or (h, w) integer array as a Web-Mercator Cloud Optimized GeoTIFF."""
    r0, r1, c0, c1 = crop
    if arr.ndim == 2:
        arr = arr[None]
    src = workdir / f"_{dest.stem}.tif"
    with rasterio.open(src, "w", driver="GTiff", width=c1 - c0, height=r1 - r0, count=arr.shape[0],
                       dtype=arr.dtype.name, nodata=0, crs=g.crs,
                       transform=g.transform * rasterio.Affine.translation(c0, r0),
                       compress="deflate", tiled=True) as dst:
        dst.write(arr[:, r0:r1, c0:c1])
    lon0, lat0, lon1, lat1 = g.geom_ll.bounds
    lat_c = (lat0 + lat1) / 2
    mres = g.res / math.cos(math.radians(lat_c))
    from rasterio.warp import transform_bounds
    te = transform_bounds("EPSG:4326", "EPSG:3857", max(lon0 - 0.05, -180), max(lat0 - 0.05, -85),
                          min(lon1 + 0.05, 180), min(lat1 + 0.05, 85))
    tmp = workdir / f"_{dest.stem}_3857.tif"
    subprocess.run(["gdalwarp", "-q", "-overwrite", "-t_srs", "EPSG:3857", "-tr", str(mres), str(mres),
                    "-te", *map(str, te), "-tap",
                    "-r", "near", "-srcnodata", "0", "-dstnodata", "0", "-co", "COMPRESS=DEFLATE",
                    str(src), str(tmp)], check=True, env=terrain.GDAL_ENV)
    dest.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(["gdal_translate", "-q", "-of", "COG", "-co", "COMPRESS=DEFLATE", "-co", "PREDICTOR=2",
                    "-co", "LEVEL=9", "-co", "BLOCKSIZE=256", "-co", "OVERVIEW_RESAMPLING=NEAREST",
                    "-co", "OVERVIEWS=AUTO" if overviews else "OVERVIEWS=NONE",
                    str(tmp), str(dest)], check=True, env=terrain.GDAL_ENV)
    src.unlink()
    tmp.unlink()


# ------------------------------------------------------------------ main per-state routine
def process_state(code: str):
    t_start = time.time()
    g = state_grid(code)
    wd = config.WORK / code
    wd.mkdir(parents=True, exist_ok=True)
    codes = neighbours(code)
    log(f"{code} {g.name}: grid {g.width}x{g.height} @ {g.res:.0f} m, network from {','.join(codes)}")

    cls, segs, towns, feats = load_network(g, codes)
    us, own = masks(g, codes)
    us_dil = ndimage.binary_dilation(us, iterations=2)
    cls[~us_dil] = 0
    segs_ok = segs  # segments outside the US are rare and only affect border refinement
    log(f"  network rasterised: {np.count_nonzero((cls > 0) & (cls <= 8)):,} road cells, "
        f"{np.count_nonzero(cls == 9):,} track, {np.count_nonzero(cls == 10):,} trail; {len(towns)} towns")

    z_fine = terrain.dem(g, wd)
    zc, rug = terrain.coarse_and_ruggedness(z_fine, g.res)
    del z_fine
    lc = terrain.landcover(g, wd)
    mult = (terrain.landcover_factor(lc) / rug).astype(np.float32)
    mult[~us] = 0.0
    log(f"  terrain ready: ruggedness mean {rug[own].mean():.2f}, water cells {np.count_nonzero(own & (lc == 80)):,}")

    roads = prune_isolated((cls >= 1) & (cls <= 8), g.res)
    tracks = prune_isolated((cls >= 1) & (cls <= config.TRACK), g.res)
    log(f"  isolated networks dropped: {np.count_nonzero((cls >= 1) & (cls <= 8) & ~roads):,} road cells")
    onpath = ((cls > 0) & us_dil).astype(np.uint8)
    zero = np.zeros(g.shape, np.float32)
    w = g.width

    fields, preds = {}, {}
    for key, src_mask in (("hike_roads", roads), ("hike_tracks", tracks)):
        T, P = travel_time(zc, mult, onpath, zero, np.flatnonzero(src_mask), g.res, False,
                           NEIGHBOURS, LENGTHS)
        fields[key], preds[key] = T * 60.0, P
        log(f"  {key}: max {np.nanmax(np.where(own & np.isfinite(T), T, np.nan)):.2f} h")

    speed_lut = np.zeros(256, np.float32)
    for k, (_, sp) in config.ROAD_CLASSES.items():
        speed_lut[k] = sp
    road_speed = speed_lut[cls]
    town_idx = []
    for x, y, *_ in towns:
        c = int((x - g.transform.c) / g.res)
        r = int((g.transform.f - y) / g.res)
        if 0 <= r < g.height and 0 <= c < g.width and us_dil[r, c]:
            town_idx.append(r * w + c)
    if town_idx:
        T, P = travel_time(zc, mult, onpath, road_speed, np.array(town_idx, np.int64), g.res, True,
                           NEIGHBOURS, LENGTHS)
        fields["trip"], preds["trip"] = T * 60.0, P
    else:
        fields["trip"] = np.full(g.shape, np.inf, np.float32)
        preds["trip"] = np.full(g.shape, -1, np.int8)
    for key, src_mask in (("dist_roads", roads), ("dist_tracks", tracks)):
        fields[key] = ndimage.distance_transform_edt(~src_mask, sampling=g.res).astype(np.float32)
    log("  fields computed")

    # ---------------- analysis
    land = own & (lc != 80) & (lc != 0)
    if land.sum() == 0:
        land = own
    area_cell = (g.res / 1000) ** 2
    sep_km = float(np.clip(math.sqrt(own.sum() * area_cell) / 15, 2, 50))
    sep_cells = sep_km * 1000 / g.res
    to_ll = g.to_ll()
    x0, y0, _, _ = g.bounds_proj()

    def cell_xy(r, c):
        return g.transform.c + (c + 0.5) * g.res, g.transform.f - (r + 0.5) * g.res

    def ll(x, y):
        lon, lat = to_ll.transform(x, y)
        return round(float(lat), 5), round(float(lon), 5)

    feat_tree = cKDTree(np.array([(f[0], f[1]) for f in feats])) if feats else None
    town_tree = cKDTree(np.array([(f[0], f[1]) for f in towns])) if towns else None

    # Top spots must be reachable over land from the same kind of network: an island with
    # only tracks is not "far from a road" when measured straight across the sea.
    reach_by = {"hike_roads": "hike_roads", "dist_roads": "hike_roads",
                "hike_tracks": "hike_tracks", "dist_tracks": "hike_tracks", "trip": "trip"}
    bands = {}
    for key, (label, unit, scale) in config.BANDS.items():
        F = fields[key]
        connected = land & np.isfinite(fields[reach_by[key]])
        is_dist = key.startswith("dist")
        unreachable = ~np.isfinite(F)
        vals = F[connected & ~unreachable]
        stats = {
            "label": label, "unit": unit,
            "max": float(vals.max()) if vals.size else None,
            "mean": float(vals.mean()) if vals.size else None,
            "median": float(np.median(vals)) if vals.size else None,
            "p90": float(np.percentile(vals, 90)) if vals.size else None,
            "unreachable_km2": round(float(np.count_nonzero(land & unreachable) * area_cell), 1),
        }
        tops = []
        for rank, (r, c) in enumerate(top_points(F, connected, config.TOP_N, sep_cells), 1):
            x, y = cell_xy(r, c)
            pt = {"rank": rank, "value": float(F[r, c])}
            route = None
            if is_dist:
                net = roads if key == "dist_roads" else tracks
                ref = refine_distance(seg_filter(segs_ok, net, g), 8 if key == "dist_roads" else config.TRACK, g, connected,
                                      r, c, float(F[r, c]))
                if ref:
                    x, y, d, qx, qy = ref
                    pt["value"] = d
                    route = [ll(x, y), ll(qx, qy)]
            else:
                path = backtrack(preds[key], r, c)
                step = max(1, len(path) // 150)
                pts = path[::step] + ([path[-1]] if (len(path) - 1) % step else [])
                route = [ll(*cell_xy(pr, pc)) for pr, pc in pts]
            pt["lat"], pt["lon"] = ll(x, y)
            rr = min(max(int((g.transform.f - y) / g.res), 0), g.height - 1)
            cc = min(max(int((x - g.transform.c) / g.res), 0), g.width - 1)
            pt["elevation_m"] = round(float(zc[rr, cc]))
            pt["landcover"] = config.LANDCOVER.get(int(lc[rr, cc]), ("Unknown", 0))[0]
            pt["all"] = {k: (None if not np.isfinite(fields[k][rr, cc]) else round(float(fields[k][rr, cc]), 1))
                         for k in config.BANDS}
            pt["all"][key] = round(pt["value"], 1)
            pt["route"] = route
            if feat_tree is not None:
                dist, i = feat_tree.query((x, y))
                fx, fy, name, kind = feats[i]
                pt["near"] = {"name": name, "kind": kind, "km": round(dist / 1000, 1),
                              "bearing": _bearing(fx, fy, x, y)}
            if town_tree is not None:
                dist, i = town_tree.query((x, y))
                tx, ty, name, pop = towns[i]
                pt["town"] = {"name": name, "km": round(dist / 1000, 1), "bearing": _bearing(tx, ty, x, y)}
            pt.update(annotate_point(pt["lat"], pt["lon"]))
            tops.append(pt)
        if tops and stats["max"] is not None:
            stats["max"] = max(stats["max"], tops[0]["value"])   # exact (vector-refined) value
        stats["top"] = tops
        bands[key] = stats
        if tops:
            log(f"  {key}: #1 {tops[0]['value']:.1f} {unit} at {tops[0]['lat']},{tops[0]['lon']}"
                f" ({tops[0].get('land', {}).get('unit', '-')})")

    # ---------------- export
    rows = np.nonzero(own.any(axis=1))[0]
    cols = np.nonzero(own.any(axis=0))[0]
    crop = (max(rows[0] - 2, 0), min(rows[-1] + 3, g.height), max(cols[0] - 2, 0), min(cols[-1] + 3, g.width))
    outdir = config.OUT / code
    for key, (_, _, scale) in config.BANDS.items():
        F = fields[key]
        inf = ~np.isfinite(F)
        # open water nobody can walk to is simply not drawn; only land without a route is flagged
        write_cog(encode(F, scale, land, inf), g, crop, outdir / f"{key}.tif", wd)

    write_cog(model_bands(cls, roads, tracks, mult, zc, own), g, crop, outdir / "model.tif", wd,
              overviews=False)

    lon0, lat0, lon1, lat1 = g.geom_ll.bounds
    summary = {
        "code": code, "name": g.name, "res_m": g.res,
        "bbox": [round(lon0, 4), round(lat0, 4), round(lon1, 4), round(lat1, 4)],
        "area_km2": round(float(own.sum() * area_cell)),
        "separation_km": round(sep_km, 1),
        "bands": bands,
        "generated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "runtime_s": round(time.time() - t_start),
    }
    (outdir / "summary.json").write_text(json.dumps(summary, separators=(",", ":")))
    for f in wd.glob("_*.tif"):
        f.unlink()
    log(f"{code} done in {summary['runtime_s']} s")
    return summary


def _bearing(fx, fy, x, y) -> str:
    """Compass direction from (fx, fy) to (x, y) in a conformal projection (close to true)."""
    if math.hypot(x - fx, y - fy) < 50:
        return ""
    ang = (math.degrees(math.atan2(x - fx, y - fy)) + 360) % 360
    return ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][int((ang + 22.5) // 45) % 8]


# ------------------------------------------------------------------ national index
def build_index():
    """Collect every state summary into index.json and simplified outlines into states.geojson."""
    states = all_states()
    index = []
    for code, row in states.iterrows():
        p = config.OUT / code / "summary.json"
        if not p.exists():
            continue
        s = json.loads(p.read_text())
        entry = {"code": code, "name": s["name"], "bbox": s["bbox"], "area_km2": s["area_km2"],
                 "res_m": s["res_m"], "bands": {}}
        for k, b in s["bands"].items():
            t = b["top"][0] if b["top"] else None
            entry["bands"][k] = {"max": b["max"], "mean": b["mean"], "median": b["median"],
                                 "unreachable_km2": b["unreachable_km2"],
                                 "top": None if t is None else {kk: t.get(kk) for kk in
                                                                ("lat", "lon", "value", "near", "land")}}
        index.append(entry)
    meta = {"generated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "bands": {k: {"label": v[0], "unit": v[1], "scale": v[2]} for k, v in config.BANDS.items()},
            "unreachable_value": config.UNREACHABLE,
            "landcover": {str(k): {"name": v[0], "factor": v[1]} for k, v in config.LANDCOVER.items()},
            "road_classes": {str(k): {"name": v[0], "kmh": v[1]} for k, v in config.ROAD_CLASSES.items()},
            "res_m": config.RES_M, "buffer_m": config.BUFFER_M}
    config.OUT.mkdir(parents=True, exist_ok=True)
    (config.OUT / "index.json").write_text(json.dumps({"meta": meta, "states": index}, separators=(",", ":")))
    gdf = states.copy()
    gdf["geometry"] = gdf.geometry.simplify(0.01, preserve_topology=True)
    gdf = gdf.reset_index()[["STUSPS", "NAME", "geometry"]].rename(columns={"STUSPS": "code", "NAME": "name"})
    gdf.to_crs("EPSG:4326").to_file(config.OUT / "states.geojson", driver="GeoJSON",
                                    COORDINATE_PRECISION=3)
    log(f"index: {len(index)} states")


def reannotate():
    """Fill in land status for top spots whose PAD-US lookup failed during a run."""
    for p in sorted(config.OUT.glob("*/summary.json")):
        s = json.loads(p.read_text())
        n = 0
        for b in s["bands"].values():
            for pt in b["top"]:
                if "land" not in pt:
                    pt.update(annotate_point(pt["lat"], pt["lon"]))
                    n += "land" in pt
        if n:
            p.write_text(json.dumps(s, separators=(",", ":")))
            log(f"{s['code']}: annotated {n} spots")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("states", nargs="*")
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--index", action="store_true", help="only rebuild index.json")
    ap.add_argument("--skip-done", action="store_true")
    ap.add_argument("--reannotate", action="store_true", help="retry missing PAD-US lookups")
    a = ap.parse_args()
    if a.reannotate:
        reannotate()
    elif not a.index:
        codes = list(all_states().index) if a.all else [s.upper() for s in a.states]
        failed = []
        for c in codes:
            if a.skip_done and (config.OUT / c / "summary.json").exists():
                continue
            try:
                process_state(c)
            except Exception:
                traceback.print_exc()
                failed.append(c)
        if failed:
            log(f"FAILED: {failed}")
    build_index()


if __name__ == "__main__":
    main()
