"""State boundaries, per-state projections and analysis grids."""
from __future__ import annotations

import math
from dataclasses import dataclass
from functools import lru_cache

import geopandas as gpd
import numpy as np
from affine import Affine
from pyproj import CRS, Transformer
from shapely.geometry import box
import shapely

from . import config
from .download import fetch

EXCLUDE = {"AS", "GU", "MP", "VI"}   # territories without usable source coverage


def project(geom, transformer: Transformer):
    """Reproject a shapely geometry with a pyproj Transformer (vectorised)."""
    return shapely.transform(geom, lambda c: np.column_stack(transformer.transform(c[:, 0], c[:, 1])))


def geofabrik_slug(name: str) -> str:
    return name.lower().replace(" ", "-")


@lru_cache(maxsize=1)
def all_states() -> gpd.GeoDataFrame:
    """All states + DC + Puerto Rico, EPSG:4269 lon/lat, indexed by USPS code."""
    path = fetch(config.CENSUS_STATES, "census/cb_2023_us_state_500k.zip")
    gdf = gpd.read_file(f"zip://{path}")
    gdf = gdf[~gdf.STUSPS.isin(EXCLUDE)].set_index("STUSPS").sort_values("NAME")
    # Alaska's outer Aleutians lie past 180°; drop them so the state doesn't wrap the globe
    ak = gdf.loc["AK", "geometry"]
    gdf.loc["AK", "geometry"] = ak.intersection(box(-179.9999, 40, -100, 80))
    return gdf[["NAME", "STATEFP", "ALAND", "geometry"]]


def _lon_range(geom) -> tuple[float, float]:
    """Longitude range, handling geometries that cross the antimeridian (Alaska)."""
    xs = np.concatenate([np.asarray(g.exterior.coords)[:, 0] for g in getattr(geom, "geoms", [geom])])
    lo, hi = xs.min(), xs.max()
    if hi - lo > 180:
        xs = np.where(xs < 0, xs + 360, xs)
        lo, hi = xs.min(), xs.max()
    return lo, hi


@dataclass
class StateGrid:
    code: str
    name: str
    geom_ll: object          # state polygon, lon/lat
    crs: CRS                 # local Lambert conformal conic
    transform: Affine        # coarse grid
    width: int
    height: int
    res: float

    @property
    def shape(self):
        return (self.height, self.width)

    @property
    def slug(self):
        return geofabrik_slug(self.name)

    def to_proj(self):
        return Transformer.from_crs("EPSG:4326", self.crs, always_xy=True)

    def to_ll(self):
        return Transformer.from_crs(self.crs, "EPSG:4326", always_xy=True)

    def geom_proj(self):
        t = self.to_proj()
        return project(self.geom_ll, t)

    def bounds_proj(self):
        x0, y1 = self.transform * (0, 0)
        x1, y0 = self.transform * (self.width, self.height)
        return x0, y0, x1, y1

    def bounds_ll(self, densify=50):
        """Lon/lat bbox of the whole grid (incl. buffer). Lon may exceed 180 for Alaska."""
        x0, y0, x1, y1 = self.bounds_proj()
        xs = np.concatenate([np.linspace(x0, x1, densify), np.full(densify, x1),
                             np.linspace(x1, x0, densify), np.full(densify, x0)])
        ys = np.concatenate([np.full(densify, y0), np.linspace(y0, y1, densify),
                             np.full(densify, y1), np.linspace(y1, y0, densify)])
        lon, lat = self.to_ll().transform(xs, ys)
        lon = np.asarray(lon)
        if lon.max() - lon.min() > 180:
            lon = np.where(lon < 0, lon + 360, lon)
        return float(lon.min()), float(np.min(lat)), float(lon.max()), float(np.max(lat))

    def fine(self):
        f = config.FINE_FACTOR
        return self.transform * Affine.scale(1 / f), self.width * f, self.height * f


def state_grid(code: str) -> StateGrid:
    states = all_states()
    row = states.loc[code]
    geom = row.geometry
    lon0, lon1 = _lon_range(geom)
    lat0, lat1 = geom.bounds[1], geom.bounds[3]
    span = lat1 - lat0
    lon_c = (lon0 + lon1) / 2
    if lon_c > 180:
        lon_c -= 360
    crs = CRS.from_proj4(
        f"+proj=lcc +lat_1={lat0 + span / 6:.4f} +lat_2={lat1 - span / 6:.4f} "
        f"+lat_0={(lat0 + lat1) / 2:.4f} +lon_0={lon_c:.4f} +x_0=0 +y_0=0 "
        f"+ellps=GRS80 +units=m +no_defs")
    res = config.RES_OVERRIDES.get(code, config.RES_M)
    t = Transformer.from_crs("EPSG:4326", crs, always_xy=True)
    gp = project(geom, t)
    minx, miny, maxx, maxy = gp.bounds
    b = config.BUFFER_M
    minx = math.floor((minx - b) / res) * res
    miny = math.floor((miny - b) / res) * res
    maxx = math.ceil((maxx + b) / res) * res
    maxy = math.ceil((maxy + b) / res) * res
    transform = Affine(res, 0, minx, 0, -res, maxy)
    return StateGrid(code, row.NAME, geom, crs, transform,
                     int(round((maxx - minx) / res)), int(round((maxy - miny) / res)), res)


def neighbours(code: str) -> list[str]:
    """States (incl. itself) whose territory overlaps this state's buffered grid."""
    if code in ("AK", "HI", "PR"):     # no land neighbours inside the US
        return [code]
    g = state_grid(code)
    x0, y0, x1, y1 = g.bounds_proj()
    t = g.to_ll()
    xs = np.linspace(x0, x1, 40)
    ys = np.linspace(y0, y1, 40)
    ring = [t.transform(x, y0) for x in xs] + [t.transform(x1, y) for y in ys] + \
           [t.transform(x, y1) for x in xs[::-1]] + [t.transform(x0, y) for y in ys[::-1]]
    from shapely.geometry import Polygon
    poly = Polygon(ring)
    if not poly.is_valid:
        poly = poly.buffer(0)
    out = []
    for c, r in all_states().iterrows():
        if r.geometry.intersects(poly) or c == code:
            out.append(c)
    return out
