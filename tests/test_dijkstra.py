import numpy as np

from pipeline.dijkstra import LENGTHS, NEIGHBOURS, backtrack, rasterize_lines, travel_time
from pipeline.terrain import coarse_and_ruggedness, tobler

RES = 100.0


def run(z, mult, trail=None, road=None, src=((50, 50),), drive=False):
    h, w = z.shape
    trail = np.zeros((h, w), np.uint8) if trail is None else trail
    road = np.zeros((h, w), np.float32) if road is None else road
    sources = np.array([r * w + c for r, c in src], dtype=np.int64)
    return travel_time(z.astype(np.float32), mult.astype(np.float32), trail, road,
                       sources, RES, drive, NEIGHBOURS, LENGTHS)


def test_flat_matches_euclidean_within_3pct():
    z = np.zeros((101, 101))
    T, _ = run(z, np.ones_like(z))
    rr, cc = np.mgrid[0:101, 0:101]
    dist_km = np.hypot(rr - 50, cc - 50) * RES / 1000
    expect = dist_km / tobler(0.0)
    mask = dist_km > 1
    ratio = T[mask] / expect[mask]
    assert ratio.min() >= 0.999
    assert ratio.max() < 1.03


def test_uphill_slower_than_downhill():
    z = np.tile(np.arange(101) * 10.0, (101, 1))     # 10% grade rising to the east
    T, _ = run(z, np.ones_like(z))
    assert T[50, 100] > T[50, 0] * 1.3


def test_tobler_peak_is_slightly_downhill():
    s = np.linspace(-0.5, 0.5, 1001)
    assert abs(s[np.argmax(tobler(s))] + 0.05) < 1e-3


def test_impassable_wall_and_no_corner_cutting():
    z = np.zeros((101, 101))
    m = np.ones_like(z)
    # diagonal one-cell wall from (0,60) to (100,-40): a staircase that 8-connected
    # paths could slip through diagonally
    for i in range(101):
        if 0 <= 60 - i < 101:
            m[i, 60 - i] = 0
    T, _ = run(z, m, src=((10, 10),))
    assert np.isinf(T[90, 90])


def test_trail_is_faster_and_water_bridged_by_trail():
    z = np.zeros((101, 101))
    m = np.full_like(z, 0.5)
    m[:, 70] = 0                         # river
    trail = np.zeros(z.shape, np.uint8)
    trail[50, :] = 1                     # trail with a bridge
    T, _ = run(z, m, trail=trail, src=((50, 0),))
    assert np.isfinite(T[50, 100])
    assert T[50, 60] < T[40, 60]


def test_backtrack_reaches_source():
    z = np.random.default_rng(0).normal(0, 5, (101, 101))
    T, pred = run(z, np.ones_like(z))
    path = backtrack(pred, 5, 95)
    assert path[-1] == (50, 50)
    vals = [T[r, c] for r, c in path]
    assert all(a >= b for a, b in zip(vals, vals[1:]))


def test_drive_mode_uses_road_speed():
    z = np.zeros((101, 101))
    road = np.zeros(z.shape, np.float32)
    road[50, :] = 60.0
    T, _ = run(z, np.full_like(z, 0.7), road=road, src=((50, 0),), drive=True)
    assert abs(T[50, 100] - 10.0 / 60.0) < 1e-3


def test_rasterize_keeps_smallest_class():
    out = np.zeros((10, 10), np.uint8)
    xy = np.array([[0.5, 9.5], [9.5, 0.5], [0.5, 0.5], [9.5, 9.5]])
    rasterize_lines(xy, np.array([0, 2, 4]), np.array([9, 3], np.uint8), out, 0.0, 10.0, 1.0, 0.3)
    assert out[4, 5] == 3 and out[5, 4] == 3 and out[0, 0] == 9
    assert (out > 0).sum() >= 18


def test_ruggedness_flat_is_one_and_rough_is_higher():
    z = np.zeros((30, 30), np.float32)
    zc, rug = coarse_and_ruggedness(z, 90.0)
    assert np.allclose(rug, 1.0)
    rough = np.random.default_rng(1).normal(0, 20, (30, 30)).astype(np.float32)
    _, rug2 = coarse_and_ruggedness(rough, 90.0)
    assert rug2.mean() > 1.5


def test_ruggedness_strips_match_direct_computation():
    from pipeline.terrain import _pace_sym
    rng = np.random.default_rng(2)
    z = np.cumsum(rng.normal(0, 3, (900, 60)), axis=0).astype(np.float32)   # 300 coarse rows
    zc, rug = coarse_and_ruggedness(z, 90.0)
    gy, gx = np.gradient(z, 30.0)
    pf = _pace_sym(np.hypot(gx, gy)).reshape(300, 3, 20, 3).mean(axis=(1, 3))
    cy, cx = np.gradient(z.reshape(300, 3, 20, 3).mean(axis=(1, 3)), 90.0)
    expect = np.clip(pf / _pace_sym(np.hypot(cx, cy)), 1, 20)
    assert np.allclose(rug, expect, rtol=1e-4)


def test_prune_isolated_drops_small_disconnected_networks():
    from pipeline.run import prune_isolated
    m = np.zeros((200, 200), bool)
    m[100, 0:200] = True          # long road crossing the grid (touches edges)
    m[20:24, 50:54] = True        # small isolated village network (~4 km at 250 m)
    m[150, 30:170] = True         # isolated but long (35 km at 250 m) -> kept
    out = prune_isolated(m, 250.0, min_km=25)
    assert out[100].all()
    assert not out[20:24, 50:54].any()
    assert out[150, 30:170].all()
