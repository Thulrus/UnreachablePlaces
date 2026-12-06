#!/usr/bin/env bash
# Package web/public/data and upload it to the "data" GitHub release, which the
# deploy workflow downloads. Split into ~1.5 GB parts to stay under the 2 GB asset limit.
set -euo pipefail
cd "$(dirname "$0")/.."
DATA=web/public/data
OUT=work/release
rm -rf "$OUT" && mkdir -p "$OUT"
# index + outlines go in the first part, then states are packed greedily
python3 - "$DATA" "$OUT" <<'PY'
import os, sys, tarfile
data, out = sys.argv[1], sys.argv[2]
limit = 1_500_000_000
items = sorted(d for d in os.listdir(data) if os.path.isdir(os.path.join(data, d)))
size = lambda p: sum(os.path.getsize(os.path.join(r, f)) for r, _, fs in os.walk(p) for f in fs)
parts, cur, cur_size = [], ["index.json", "states.geojson"], 0
for d in items:
    s = size(os.path.join(data, d))
    if cur_size + s > limit and cur:
        parts.append(cur); cur, cur_size = [], 0
    cur.append(d); cur_size += s
parts.append(cur)
for i, names in enumerate(parts, 1):
    with tarfile.open(os.path.join(out, f"data-{i}.tar"), "w") as t:
        for n in names:
            t.add(os.path.join(data, n), arcname=n)
    print(f"data-{i}.tar: {len(names)} entries")
PY
if ! gh release view data >/dev/null 2>&1; then
  gh release create data --title "Map data" --notes "Generated map data for the web app (see pipeline/). Rebuilt with python -m pipeline.run --all." --latest=false
fi
# upload (replacing same-named parts) first, then remove stale parts, so a deploy running
# meanwhile never sees an empty release
gh release upload data "$OUT"/data-*.tar --clobber
for a in $(gh release view data --json assets -q '.assets[].name'); do
  [ -e "$OUT/$a" ] || gh release delete-asset data "$a" -y
done
echo "Uploaded. Trigger a deploy with: gh workflow run deploy.yml"
