"""Run the pipeline for many states in parallel (largest first), then rebuild the index.

    PYTHONPATH=. .venv/bin/python tools/run_batch.py [--workers 3] [--force] [CODES...]
"""
import argparse
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

from pipeline import config
from pipeline.states import all_states

ap = argparse.ArgumentParser()
ap.add_argument("codes", nargs="*")
ap.add_argument("--workers", type=int, default=3)
ap.add_argument("--force", action="store_true")
a = ap.parse_args()

states = all_states()
codes = [c.upper() for c in a.codes] or list(states.sort_values("ALAND", ascending=False).index)
if not a.force:
    codes = [c for c in codes if not (config.OUT / c / "summary.json").exists()]
print(f"{len(codes)} states: {' '.join(codes)}", flush=True)
(config.WORK / "logs").mkdir(parents=True, exist_ok=True)


def run(code):
    with open(config.WORK / "logs" / f"{code}.log", "w") as f:
        r = subprocess.run([sys.executable, "-m", "pipeline.run", code], stdout=f, stderr=subprocess.STDOUT)
    ok = r.returncode == 0 and (config.OUT / code / "summary.json").exists()
    print(f"{code}: {'ok' if ok else 'FAILED'}", flush=True)
    return code, ok


with ThreadPoolExecutor(a.workers) as ex:
    results = list(ex.map(run, codes))
subprocess.run([sys.executable, "-m", "pipeline.run", "--index"])
failed = [c for c, ok in results if not ok]
print("failed:", failed or "none")
