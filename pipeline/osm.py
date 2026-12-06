"""Extract roads, tracks, trails, towns and named features from Geofabrik extracts.

Output per source state (cache/osm/<slug>.npz):
  lines_xy  float64 (N, 2) lon/lat of all way vertices, concatenated
  lines_off int64   (M+1,)  offsets into lines_xy for each way
  lines_cls uint8   (M,)    class code (see config.ROAD_CLASSES)
  towns_xy / towns_name / towns_pop     place=city|town nodes
  feat_xy / feat_name / feat_kind       named peaks, places etc. for labelling
"""
from __future__ import annotations

import json
import os

import numpy as np
import osmium

from . import config
from .download import fetch

FEATURE_KEYS = {
    "natural": {"peak", "saddle", "volcano", "spring", "arch", "cave_entrance", "glacier", "ridge"},
    "place": {"city", "town", "village", "hamlet", "locality", "isolated_dwelling"},
    "tourism": {"viewpoint", "wilderness_hut", "alpine_hut"},
    "waterway": {"waterfall"},
}


def classify(tags) -> int:
    hw = tags.get("highway")
    cls = config.HIGHWAY_TO_CLASS.get(hw, 0)
    if not cls:
        return 0
    access = tags.get("access")
    foot = tags.get("foot")
    if cls == config.TRAIL:
        if access in config.NO_ACCESS and foot not in ("yes", "designated", "permissive"):
            return 0
        if foot in config.NO_ACCESS:
            return 0
        return cls
    # roads and tracks: closed to the public -> at best a walking route
    motor = tags.get("motor_vehicle") or tags.get("vehicle")
    if access in config.NO_ACCESS:
        return config.TRAIL if foot in ("yes", "designated", "permissive") else 0
    if motor in config.NO_ACCESS:
        return config.TRAIL if foot not in config.NO_ACCESS else 0
    if cls == 8 and tags.get("service") in ("driveway", "parking_aisle", "drive-through"):
        # still a road a car can reach, keep it
        return cls
    return cls


def extract(slug: str) -> dict:
    out = config.CACHE / "osm" / f"{slug}.npz"
    if out.exists():
        return dict(np.load(out, allow_pickle=False))
    pbf = fetch(config.GEOFABRIK.format(slug=slug), f"osm/{slug}-latest.osm.pbf")
    print(f"  parsing {pbf.name} ...", flush=True)

    xy_chunks, offs, cls_list = [], [0], []
    towns_xy, towns_name, towns_pop = [], [], []
    feat_xy, feat_name, feat_kind = [], [], []
    n_pts = 0
    buf = []

    fp = (osmium.FileProcessor(str(pbf))
          .with_locations("flex_mem")
          .with_filter(osmium.filter.KeyFilter("highway", "place", "natural", "tourism", "waterway")))
    for obj in fp:
        if obj.is_way():
            c = classify(obj.tags)
            if not c:
                continue
            try:
                pts = [(n.lon, n.lat) for n in obj.nodes]
            except osmium.InvalidLocationError:
                pts = [(n.lon, n.lat) for n in obj.nodes if n.location.valid()]
            if len(pts) < 2:
                if len(pts) == 1:   # keep isolated points as a degenerate segment
                    pts = pts * 2
                else:
                    continue
            buf.extend(pts)
            n_pts += len(pts)
            offs.append(n_pts)
            cls_list.append(c)
            if len(buf) > 2_000_000:
                xy_chunks.append(np.asarray(buf, dtype=np.float64))
                buf = []
        elif obj.is_node():
            tags = obj.tags
            name = tags.get("name")
            if not name:
                continue
            loc = obj.location
            if tags.get("place") in ("city", "town"):
                towns_xy.append((loc.lon, loc.lat))
                towns_name.append(name)
                try:
                    towns_pop.append(int(float(tags.get("population", "0").replace(",", ""))))
                except ValueError:
                    towns_pop.append(0)
            for k, vals in FEATURE_KEYS.items():
                v = tags.get(k)
                if v in vals:
                    feat_xy.append((loc.lon, loc.lat))
                    feat_name.append(name)
                    feat_kind.append(v)
                    break
    if buf:
        xy_chunks.append(np.asarray(buf, dtype=np.float64))

    data = {
        "lines_xy": np.concatenate(xy_chunks) if xy_chunks else np.zeros((0, 2)),
        "lines_off": np.asarray(offs, dtype=np.int64),
        "lines_cls": np.asarray(cls_list, dtype=np.uint8),
        "towns_xy": np.asarray(towns_xy, dtype=np.float64).reshape(-1, 2),
        "towns_name": np.asarray(json.dumps(towns_name)),
        "towns_pop": np.asarray(towns_pop, dtype=np.int64),
        "feat_xy": np.asarray(feat_xy, dtype=np.float64).reshape(-1, 2),
        "feat_name": np.asarray(json.dumps(feat_name)),
        "feat_kind": np.asarray(json.dumps(feat_kind)),
    }
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(f"{out.stem}.{os.getpid()}.tmp.npz")
    np.savez(tmp, **data)
    os.replace(tmp, out)
    counts = np.bincount(data["lines_cls"], minlength=11)
    print(f"  {slug}: {len(cls_list):,} ways ({counts[1:9].sum():,} roads, "
          f"{counts[9]:,} tracks, {counts[10]:,} trails), {len(towns_name)} towns", flush=True)
    return data
