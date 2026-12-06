# Unreachable Places

**How far can you get from a road in each US state?**

An interactive map of the most remote spots in all 50 states, DC and Puerto Rico. "Remote" is
measured in **hours of hiking from the nearest road**, accounting for slope, ruggedness, land
cover, water and trails. Straight-line distance and drive-then-hike time from the nearest town
are also available.

🌐 **Live site:** <https://thulrus.github.io/UnreachablePlaces/>

## What it computes

For every 250 m cell (500 m in Alaska) the pipeline computes five layers:

| Layer | Meaning |
|---|---|
| `hike_roads` | Fastest walking time from any public road |
| `hike_tracks` | Same, but unpaved 4x4 / forest tracks also count as roads |
| `dist_roads` | Straight-line distance to the nearest road (the classic "pole of inaccessibility") |
| `dist_tracks` | Same, counting tracks |
| `trip` | Drive from the nearest town or city, then hike |

For each layer it reports the top 10 spots per state, kept well apart from each other. The
straight-line spots are refined against the exact road geometry. Each spot is annotated with the
nearest named feature, the nearest town, and its land status from PAD-US. Spots on military land
and other closed land are flagged.

### Model

- **Walking speed** comes from [Tobler's hiking function](https://en.wikipedia.org/wiki/Tobler%27s_hiking_function),
  and depends on direction: going uphill costs more than going downhill. Trails and tracks give full speed.
  Off-trail, speed is scaled by an ESA WorldCover land-cover factor (forest 50%, grass 70%, wetland 30%, …).
- **Ruggedness.** Slope is measured on a grid at ⅓ of the cell size (Copernicus GLO-90 elevation). Each cell
  is slowed by how much harder its sub-cell terrain is to cross than its average slope suggests, so cliffs
  and badlands still count.
- **Isolated road networks** under 25 km that connect to nothing (e.g. Supai village in the Grand Canyon)
  aren't counted as access points.
- **Water** is impassable except where a road or trail crosses it. Islands show up as *no land route*.
- **Borders.** Roads within 40 km outside a state are included, so spots near a border aren't falsely remote.
  Routes only use US land.
- **Search.** Multi-source Dijkstra on a 16-connected grid (numba), with ~3% grid error. All constants are in
  [`pipeline/config.py`](pipeline/config.py).

**Validation:** the straight-line #1 for Wyoming is in Yellowstone's Thorofare region, 21.66 mi (34.9 km)
from a road. That matches the published "most remote spot in the lower 48" (≈21.7 mi).

## Repository layout

```text
pipeline/            Python data pipeline
  config.py          every model constant + data source URLs
  states.py          Census boundaries, per-state Lambert conformal grids
  osm.py             roads / tracks / trails / towns / names from Geofabrik extracts (pyosmium)
  terrain.py         Copernicus DEM + ESA WorldCover onto the grid, ruggedness
  dijkstra.py        numba kernels: line rasterisation, anisotropic Dijkstra, backtracking
  annotate.py        PAD-US land-status lookup
  run.py             per-state run, top-N analysis, COG + JSON export, national index
tests/               pytest checks of the kernels
web/                 Vite + OpenLayers single-page app (reads the COGs directly in the browser)
tools/               screenshots, data publishing
.github/workflows/   GitHub Pages deployment
```

## Running the pipeline

Requires Python 3.12, GDAL command-line tools (`gdalwarp`, `gdal_translate`) and about 25 GB of
free disk for cached source data.

```bash
uv venv --python 3.12 .venv && uv pip install --python .venv -e ".[dev]"
.venv/bin/python -m pytest
PYTHONPATH=. .venv/bin/python -m pipeline.run UT WY      # a few states (~1–4 min each)
PYTHONPATH=. .venv/bin/python -m pipeline.run --all --skip-done
```

Source data is downloaded on first use into `cache/`: OSM extracts (~11 GB), Copernicus tiles, and
WorldCover read through HTTP range requests. Results are written to `web/public/data/<STATE>/`:
five cloud-optimized GeoTIFFs (Web Mercator, uint16) plus a `summary.json`. The national
`index.json` and `states.geojson` go in the same folder.

## Running the web app

```bash
cd web && npm install && npm run dev     # http://localhost:5173
```

## Deploying

The map data (~0.5 GB) is not committed. It is stored as assets on the `data` GitHub release:

```bash
tools/publish_data.sh          # pack web/public/data and upload it to the release
gh workflow run deploy.yml     # build the site and deploy to GitHub Pages
```

Pushing changes under `web/` to `main` also redeploys.

## Data sources and licences

- Roads, trails, places: © OpenStreetMap contributors, ODbL (via Geofabrik)
- Elevation: Copernicus DEM GLO-90 © DLR e.V. 2010–2014 and © Airbus Defence and Space GmbH 2014–2018, provided under COPERNICUS by the European Union and ESA
- Land cover: ESA WorldCover 10 m 2021 v200, CC BY 4.0
- Land status: USGS PAD-US 4.1
- Boundaries: US Census Bureau cartographic boundaries 2023

Code is MIT licensed (see `LICENSE`).
