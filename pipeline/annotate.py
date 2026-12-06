"""Land-management annotation of points from PAD-US 4.1 (USGS Protected Areas Database)."""
from __future__ import annotations

import json
import time

from . import config
from .download import get_json

# Pub_Access: OA open, RA restricted, XA closed, UK unknown. Higher = more restrictive.
_ACCESS_RANK = {"OA": 0, "UK": 1, "RA": 2, "XA": 3}
# Prefer fee/easement (who actually manages the ground) over designation overlays
_CLASS_RANK = {"Fee": 0, "Easement": 1, "Designation": 2, "Proclamation": 3, "Marine": 4}


def annotate_point(lat: float, lon: float) -> dict:
    cache = config.CACHE / "padus" / f"{lat:.5f}_{lon:.5f}.json"
    if cache.exists():
        data = json.loads(cache.read_text())
    else:
        data = None
        for attempt in range(5):
            try:
                data = get_json(config.PADUS_QUERY, {
                    "geometry": f"{lon},{lat}", "geometryType": "esriGeometryPoint", "inSR": "4326",
                    "spatialRel": "esriSpatialRelIntersects", "returnGeometry": "false", "f": "json",
                    "outFields": "FeatClass,Unit_Nm,Mang_Name,Mang_Type,Des_Tp,Pub_Access,GAP_Sts",
                })
            except Exception as e:
                data = {"error": str(e)}
            if "error" not in data:
                break
            time.sleep(5 * (attempt + 1))    # the service rate-limits bursts
        if data is None or "error" in data:  # annotation is optional; never fail the state for it
            print(f"  PAD-US lookup failed for {lat},{lon}: {data and data.get('error')}")
            return {}
        cache.parent.mkdir(parents=True, exist_ok=True)
        cache.write_text(json.dumps(data))
    feats = [f["attributes"] for f in data.get("features", [])]
    if not feats:
        return {"land": {"unit": None, "manager": None, "access": "UK", "units": []}}
    feats.sort(key=lambda a: (_CLASS_RANK.get(a.get("FeatClass"), 9), a.get("Unit_Nm") or ""))
    main = feats[0]
    # Access comes from the parcel that actually owns/manages the ground (fee/easement);
    # designation overlays such as wilderness are "restricted" only to vehicles/bikes.
    owners = [a for a in feats if a.get("FeatClass") in ("Fee", "Easement")]
    pool = owners or feats
    access = max((a.get("Pub_Access") or "UK" for a in pool), key=lambda x: _ACCESS_RANK.get(x, 1))
    if any(a.get("Mang_Name") == "DOD" and a.get("Pub_Access") == "XA" for a in feats):
        access = "XA"
    # Department of Energy sites (Nevada Test Site, Hanford, INL, Los Alamos...) are closed
    # to the public even where PAD-US records access as unknown.
    if main.get("Mang_Name") == "DOE" and access == "UK":
        access = "XA"
    units = []
    for a in feats:
        u = a.get("Unit_Nm")
        if u and u not in units:
            units.append(u)
    military = any(a.get("Mang_Name") in ("DOD", "DOE") or a.get("Des_Tp") == "MIL" for a in feats)
    wilderness = any(a.get("Des_Tp") in ("WA", "WSA") for a in feats)
    return {"land": {"unit": main.get("Unit_Nm"), "manager": main.get("Mang_Name"),
                     "manager_type": main.get("Mang_Type"), "access": access, "units": units[:5],
                     "military": military, "wilderness": wilderness}}
