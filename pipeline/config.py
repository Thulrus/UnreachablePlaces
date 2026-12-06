"""Model constants and paths for the Unreachable Places pipeline.

Every tunable number in the model lives here so it is documented in one place
(the web app's "How it works" panel describes the same values).
"""
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WORK = ROOT / "work"            # per-state intermediate products
CACHE = ROOT / "cache"          # downloaded source data (shared between states)
OUT = ROOT / "web" / "public" / "data"   # files served by the web app

# ---------------------------------------------------------------- grid
RES_M = 250                     # analysis cell size (metres)
RES_OVERRIDES = {"AK": 500}     # Alaska is huge; 500 m keeps it tractable
FINE_FACTOR = 3                 # DEM is sampled at RES/3 to measure sub-cell ruggedness
BUFFER_M = 40_000               # roads/terrain this far outside the state are included
MIN_NETWORK_KM = 25             # road networks smaller than this, not connected to anything, don't count

# ---------------------------------------------------------------- OSM classes
# code -> (label, driving speed km/h). Codes 1-8 = "roads", 9 = tracks, 10 = trails.
ROAD_CLASSES = {
    1: ("motorway", 100.0),
    2: ("trunk", 85.0),
    3: ("primary", 70.0),
    4: ("secondary", 60.0),
    5: ("tertiary", 50.0),
    6: ("unclassified", 40.0),
    7: ("residential", 30.0),
    8: ("service", 20.0),
    9: ("track", 15.0),
    10: ("trail", 0.0),
}
TRACK = 9
TRAIL = 10

HIGHWAY_TO_CLASS = {
    "motorway": 1, "motorway_link": 1,
    "trunk": 2, "trunk_link": 2,
    "primary": 3, "primary_link": 3,
    "secondary": 4, "secondary_link": 4,
    "tertiary": 5, "tertiary_link": 5,
    "unclassified": 6,
    "residential": 7, "living_street": 7, "road": 7,
    "service": 8,
    "track": 9,
    "path": 10, "footway": 10, "bridleway": 10, "steps": 10, "cycleway": 10,
    "pedestrian": 10,
}
NO_ACCESS = {"no", "private"}

# ---------------------------------------------------------------- walking model
# Tobler's hiking function: v = 6 * exp(-3.5 * |tan(slope) + 0.05|) km/h on a trail.
TOBLER_MAX_KMH = 6.0
# Off-trail walking speed = Tobler * landcover factor / ruggedness.
# Grassland ~0.7 reproduces Tobler's own 0.6 off-path factor; the others are
# relative to it, in line with orienteering/evacuation-model speed tables.
# ESA WorldCover classes:
LANDCOVER = {
    10: ("Tree cover", 0.50),
    20: ("Shrubland", 0.60),
    30: ("Grassland", 0.70),
    40: ("Cropland", 0.65),
    50: ("Built-up", 0.70),
    60: ("Bare / sparse vegetation", 0.70),
    70: ("Snow and ice", 0.35),
    80: ("Open water", 0.0),        # impassable on foot (bridges via trails/roads)
    90: ("Herbaceous wetland", 0.30),
    95: ("Mangroves", 0.15),
    100: ("Moss and lichen", 0.50),
}
LANDCOVER_DEFAULT = 0.60
RUGGEDNESS_MAX = 20.0           # cap on the sub-cell steepness penalty

# ---------------------------------------------------------------- outputs
# key -> (label, unit, scale). Stored value = round(value / scale) + 1 (0 = nodata).
BANDS = {
    "hike_roads": ("Hiking time from nearest road", "min", 1.0),
    "hike_tracks": ("Hiking time from nearest road or 4x4 track", "min", 1.0),
    "dist_roads": ("Straight-line distance to nearest road", "m", 10.0),
    "dist_tracks": ("Straight-line distance to nearest road or 4x4 track", "m", 10.0),
    "trip": ("Drive + hike time from nearest town", "min", 1.0),
}
UNREACHABLE = 65535             # stored value for "no land route exists"
TOP_N = 10

# ---------------------------------------------------------------- sources
CENSUS_STATES = "https://www2.census.gov/geo/tiger/GENZ2023/shp/cb_2023_us_state_500k.zip"
GEOFABRIK = "https://download.geofabrik.de/north-america/us/{slug}/{slug}-latest.osm.pbf"
COP_DEM_LIST = "https://copernicus-dem-90m.s3.amazonaws.com/tileList.txt"
COP_DEM_TILE = "https://copernicus-dem-90m.s3.amazonaws.com/{name}/{name}.tif"
WORLDCOVER_BUCKET = "https://esa-worldcover.s3.eu-central-1.amazonaws.com"
WORLDCOVER_TILE = WORLDCOVER_BUCKET + "/v200/2021/map/ESA_WorldCover_10m_2021_v200_{tile}_Map.tif"
PADUS_QUERY = ("https://services.arcgis.com/v01gqwM5QqNysAAi/arcgis/rest/services/"
               "Manager_Name_PADUS/FeatureServer/0/query")
USER_AGENT = "unreachable-places-pipeline/2.0 (+https://github.com/Thulrus/UnreachablePlaces)"
