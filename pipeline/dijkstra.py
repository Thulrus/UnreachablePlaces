"""Numba kernels: line rasterisation and anisotropic multi-source Dijkstra on a grid."""
from __future__ import annotations

import math

import numba as nb
import numpy as np

# 16-neighbourhood: 4 orthogonal, 4 diagonal, 8 knight moves. Knight moves cut the
# metric error of an 8-connected grid from ~8% to ~3%.
# columns: dr, dc, then two "through" cells (dr, dc) that must be passable (or 0,0)
_NB = np.array([
    [0, 1, 0, 0, 0, 0], [0, -1, 0, 0, 0, 0], [1, 0, 0, 0, 0, 0], [-1, 0, 0, 0, 0, 0],
    [1, 1, 0, 1, 1, 0], [1, -1, 0, -1, 1, 0], [-1, 1, 0, 1, -1, 0], [-1, -1, 0, -1, -1, 0],
    [1, 2, 0, 1, 1, 1], [1, -2, 0, -1, 1, -1], [-1, 2, 0, 1, -1, 1], [-1, -2, 0, -1, -1, -1],
    [2, 1, 1, 0, 1, 1], [2, -1, 1, 0, 1, -1], [-2, 1, -1, 0, -1, 1], [-2, -1, -1, 0, -1, -1],
], dtype=np.int64)
_LEN = np.sqrt((_NB[:, 0] ** 2 + _NB[:, 1] ** 2).astype(np.float64))
NEIGHBOURS = _NB
LENGTHS = _LEN


@nb.njit(cache=True)
def rasterize_lines(xy, off, cls, out, x0, y0, res, step):
    """Burn polylines into `out`, keeping the smallest non-zero class code per cell.

    xy are projected coords; grid origin (x0 = left, y0 = top), square cells of `res`.
    """
    h, w = out.shape
    for i in range(len(off) - 1):
        c = cls[i]
        for j in range(off[i], off[i + 1] - 1):
            ax, ay = xy[j, 0], xy[j, 1]
            bx, by = xy[j + 1, 0], xy[j + 1, 1]
            seg = math.hypot(bx - ax, by - ay)
            n = int(seg / step) + 1
            for k in range(n + 1):
                t = k / n
                col = int((ax + (bx - ax) * t - x0) / res)
                row = int((y0 - (ay + (by - ay) * t)) / res)
                if 0 <= row < h and 0 <= col < w:
                    cur = out[row, col]
                    if cur == 0 or c < cur:
                        out[row, col] = c


@nb.njit(cache=True, inline="always")
def _tobler(s):
    return 6.0 * math.exp(-3.5 * abs(s + 0.05))


@nb.njit(cache=True, inline="always")
def _passable(i, mult, trail, road_speed):
    return mult[i] > 0.0 or trail[i] != 0 or road_speed[i] > 0.0


@nb.njit(cache=True, inline="always")
def _pace(i, v, mult, trail, road_speed, drive):
    """Hours per km to cross cell i at Tobler speed v (km/h)."""
    if drive and road_speed[i] > 0.0:
        return 1.0 / road_speed[i]
    if trail[i] != 0 or road_speed[i] > 0.0:
        return 1.0 / v
    return 1.0 / (v * mult[i])


@nb.njit(cache=True)
def travel_time(z, mult, trail, road_speed, sources, res, drive, nbrs, lens):
    """Minimum travel time (hours) from any source cell to every cell.

    z           elevation (m), flattened
    mult        off-trail speed multiplier (0 = impassable), flattened
    trail       1 where a trail/track lets you walk at full Tobler speed
    road_speed  km/h where a drivable road exists (used when drive=True)
    Returns (time, predecessor neighbour index; -1 at sources / unreached).
    """
    h, w = z.shape
    n = h * w
    zf = z.ravel()
    mf = mult.ravel()
    tf = trail.ravel()
    rf = road_speed.ravel()
    T = np.full(n, np.inf, dtype=np.float64)
    pred = np.full(n, -1, dtype=np.int8)
    done = np.zeros(n, dtype=np.bool_)

    cap = max(1024, len(sources) * 2)
    hk = np.empty(cap, dtype=np.float64)
    hv = np.empty(cap, dtype=np.int64)
    size = 0
    for s in sources:
        if T[s] > 0.0:
            T[s] = 0.0
            # push
            if size == cap:
                cap *= 2
                nk = np.empty(cap, dtype=np.float64); nk[:size] = hk[:size]; hk = nk
                nv = np.empty(cap, dtype=np.int64); nv[:size] = hv[:size]; hv = nv
            hk[size] = 0.0
            hv[size] = s
            size += 1
    # all keys are 0 -> already a valid heap

    nnb = nbrs.shape[0]
    while size > 0:
        # pop min
        key = hk[0]
        cur = hv[0]
        size -= 1
        if size > 0:
            lk = hk[size]; lv = hv[size]
            i = 0
            while True:
                l = 2 * i + 1
                if l >= size:
                    break
                r = l + 1
                m = l
                if r < size and hk[r] < hk[l]:
                    m = r
                if hk[m] < lk:
                    hk[i] = hk[m]; hv[i] = hv[m]; i = m
                else:
                    break
            hk[i] = lk; hv[i] = lv
        if done[cur] or key > T[cur]:
            continue
        done[cur] = True
        r0 = cur // w
        c0 = cur - r0 * w
        za = zf[cur]
        for k in range(nnb):
            r1 = r0 + nbrs[k, 0]
            c1 = c0 + nbrs[k, 1]
            if r1 < 0 or r1 >= h or c1 < 0 or c1 >= w:
                continue
            nxt = r1 * w + c1
            if done[nxt] or not _passable(nxt, mf, tf, rf):
                continue
            # no corner cutting through impassable cells
            if nbrs[k, 2] != 0 or nbrs[k, 3] != 0:
                a = (r0 + nbrs[k, 2]) * w + (c0 + nbrs[k, 3])
                b = (r0 + nbrs[k, 4]) * w + (c0 + nbrs[k, 5])
                if not _passable(a, mf, tf, rf) or not _passable(b, mf, tf, rf):
                    continue
            d = lens[k] * res
            v = _tobler((zf[nxt] - za) / d)
            pa = _pace(cur, v, mf, tf, rf, drive) if _passable(cur, mf, tf, rf) else _pace(nxt, v, mf, tf, rf, drive)
            pb = _pace(nxt, v, mf, tf, rf, drive)
            nt = key + d / 1000.0 * 0.5 * (pa + pb)
            if nt < T[nxt]:
                T[nxt] = nt
                pred[nxt] = k
                if size == cap:
                    cap *= 2
                    nk = np.empty(cap, dtype=np.float64); nk[:size] = hk[:size]; hk = nk
                    nv = np.empty(cap, dtype=np.int64); nv[:size] = hv[:size]; hv = nv
                # sift up
                i = size
                size += 1
                while i > 0:
                    p = (i - 1) // 2
                    if hk[p] > nt:
                        hk[i] = hk[p]; hv[i] = hv[p]; i = p
                    else:
                        break
                hk[i] = nt
                hv[i] = nxt
    return T.reshape(h, w).astype(np.float32), pred.reshape(h, w)


def backtrack(pred: np.ndarray, row: int, col: int, max_steps: int = 200_000) -> list[tuple[int, int]]:
    """Follow predecessor links from (row, col) back to a source cell."""
    path = [(row, col)]
    for _ in range(max_steps):
        k = pred[row, col]
        if k < 0:
            break
        row -= int(_NB[k, 0])
        col -= int(_NB[k, 1])
        path.append((row, col))
    return path
