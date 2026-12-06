"""Cached, retrying HTTP downloads."""
from __future__ import annotations

import os
import time
from pathlib import Path

import requests

from . import config

_session = requests.Session()
_session.headers["User-Agent"] = config.USER_AGENT


def fetch(url: str, rel: str, retries: int = 4, missing_ok: bool = False) -> Path | None:
    """Download url to cache/rel once; return the local path (None if 404 and missing_ok)."""
    dest = config.CACHE / rel
    if dest.exists():
        return dest
    marker = dest.with_suffix(dest.suffix + ".missing")
    if missing_ok and marker.exists():
        return None
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + f".{os.getpid()}.part")
    for attempt in range(retries):
        try:
            with _session.get(url, stream=True, timeout=120) as r:
                if r.status_code in (403, 404) and missing_ok:
                    marker.touch()
                    return None
                r.raise_for_status()
                with open(tmp, "wb") as f:
                    for chunk in r.iter_content(1 << 20):
                        f.write(chunk)
            os.replace(tmp, dest)
            return dest
        except requests.RequestException as e:
            if attempt == retries - 1:
                raise
            print(f"  retry {attempt + 1} for {url}: {e}")
            time.sleep(5 * (attempt + 1))
    return None


def get_json(url: str, params: dict, retries: int = 4) -> dict:
    for attempt in range(retries):
        try:
            r = _session.get(url, params=params, timeout=60)
            r.raise_for_status()
            return r.json()
        except (requests.RequestException, ValueError):
            if attempt == retries - 1:
                raise
            time.sleep(3 * (attempt + 1))
    return {}
