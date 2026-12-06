// Recomputes hiking time for a user-drawn region. Same model as pipeline/dijkstra.py:
// Tobler's hiking function (anisotropic), 16-connected grid, no corner cutting through
// impassable cells, trails/tracks at full Tobler speed, land cover + ruggedness off-trail.

const NB = [
  [0, 1, 0, 0, 0, 0], [0, -1, 0, 0, 0, 0], [1, 0, 0, 0, 0, 0], [-1, 0, 0, 0, 0, 0],
  [1, 1, 0, 1, 1, 0], [1, -1, 0, -1, 1, 0], [-1, 1, 0, 1, -1, 0], [-1, -1, 0, -1, -1, 0],
  [1, 2, 0, 1, 1, 1], [1, -2, 0, -1, 1, -1], [-1, 2, 0, 1, -1, 1], [-1, -2, 0, -1, -1, -1],
  [2, 1, 1, 0, 1, 1], [2, -1, 1, 0, 1, -1], [-2, 1, -1, 0, -1, 1], [-2, -1, -1, 0, -1, -1],
];
const LEN = NB.map(([r, c]) => Math.hypot(r, c));

class Heap {
  constructor(cap) { this.k = new Float64Array(cap); this.v = new Int32Array(cap); this.n = 0; }
  push(key, val) {
    if (this.n === this.k.length) {
      const k = new Float64Array(this.n * 2); k.set(this.k); this.k = k;
      const v = new Int32Array(this.n * 2); v.set(this.v); this.v = v;
    }
    let i = this.n++;
    const K = this.k, V = this.v;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (K[p] <= key) break;
      K[i] = K[p]; V[i] = V[p]; i = p;
    }
    K[i] = key; V[i] = val;
  }
  pop() { // returns index into internal arrays' former top via this.topKey/topVal
    const K = this.k, V = this.v;
    this.topKey = K[0]; this.topVal = V[0];
    const n = --this.n;
    if (n > 0) {
      const lk = K[n], lv = V[n];
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        if (l >= n) break;
        const r = l + 1;
        const m = r < n && K[r] < K[l] ? r : l;
        if (K[m] >= lk) break;
        K[i] = K[m]; V[i] = V[m]; i = m;
      }
      K[i] = lk; V[i] = lv;
    }
  }
}

self.onmessage = (e) => {
  const { W, H, code, elev, rowRes, inside, params, sepMeters } = e.data;
  const t0 = performance.now();
  const n = W * H;
  const srcMax = params.sources;            // 3 major, 8 all roads, 9 + tracks
  const useTrails = params.trails;
  const pace = params.pace;                 // walking speed multiplier
  const offTrail = params.offTrail;         // off-trail speed multiplier

  // decode model
  const mult = new Float32Array(n);
  const onpath = new Uint8Array(n);
  const z = new Float32Array(n);
  const sources = [];
  for (let i = 0; i < n; i++) {
    const v = code[i];
    if (v <= 0) continue;
    const cls = (v - 1) >> 7;
    const sp = ((v - 1) & 127) / 100;
    mult[i] = Math.min(1, sp * offTrail);
    if (cls >= 1 && (cls <= 9 || useTrails)) onpath[i] = 1;
    if (cls >= 1 && cls <= srcMax) sources.push(i);
    z[i] = elev[i] - 1000;
  }
  const passable = (i) => mult[i] > 0 || onpath[i] === 1;

  const T = new Float64Array(n).fill(Infinity);
  const pred = new Int8Array(n).fill(-1);
  const done = new Uint8Array(n);
  const heap = new Heap(Math.max(1024, sources.length * 2));
  for (const s of sources) { T[s] = 0; heap.push(0, s); }

  let processed = 0;
  while (heap.n > 0) {
    heap.pop();
    const key = heap.topKey, cur = heap.topVal;
    if (done[cur] || key > T[cur]) continue;
    done[cur] = 1;
    if ((++processed & 0x3ffff) === 0) self.postMessage({ progress: processed / n });
    const r0 = (cur / W) | 0, c0 = cur - r0 * W;
    const za = z[cur];
    const curPass = passable(cur);
    for (let k = 0; k < 16; k++) {
      const nb = NB[k];
      const r1 = r0 + nb[0], c1 = c0 + nb[1];
      if (r1 < 0 || r1 >= H || c1 < 0 || c1 >= W) continue;
      const nxt = r1 * W + c1;
      if (done[nxt] || !passable(nxt)) continue;
      if (nb[2] || nb[3]) {
        if (!passable((r0 + nb[2]) * W + c0 + nb[3]) || !passable((r0 + nb[4]) * W + c0 + nb[5])) continue;
      }
      const d = LEN[k] * 0.5 * (rowRes[r0] + rowRes[r1]);          // metres on the ground
      const s = (z[nxt] - za) / d;
      const v = 6 * Math.exp(-3.5 * Math.abs(s + 0.05)) * pace;     // km/h
      const pb = onpath[nxt] ? 1 / v : 1 / (v * mult[nxt]);
      const pa = !curPass ? pb : onpath[cur] ? 1 / v : 1 / (v * mult[cur]);
      const nt = key + (d / 1000) * 0.5 * (pa + pb);
      if (nt < T[nxt]) { T[nxt] = nt; pred[nxt] = k; heap.push(nt, nxt); }
    }
  }

  // minutes, plus statistics and top spots inside the drawn polygon
  const minutes = new Float32Array(n);
  const vals = [];
  let unreachable = 0, cellsIn = 0;
  for (let i = 0; i < n; i++) {
    minutes[i] = T[i] * 60;
    if (!inside[i] || code[i] <= 0) continue;
    if (mult[i] === 0 && !onpath[i]) continue;      // open water
    cellsIn++;
    if (isFinite(T[i])) vals.push(minutes[i]); else unreachable++;
  }
  const sorted = Float32Array.from(vals).sort();
  const q = (p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null);
  const stats = { max: q(1), median: q(0.5), p90: q(0.9), mean: sorted.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null, cells: cellsIn, unreachable };

  const order = [];
  for (let i = 0; i < n; i++) if (inside[i] && isFinite(T[i]) && T[i] > 0) order.push(i);
  order.sort((a, b) => T[b] - T[a]);
  const picks = [];
  for (const i of order) {
    const r = (i / W) | 0, c = i - r * W;
    const ok = picks.every((p) => {
      const dr = (r - p.r) * rowRes[r], dc = (c - p.c) * rowRes[r];
      return dr * dr + dc * dc >= sepMeters * sepMeters;
    });
    if (!ok) continue;
    const route = [[r, c]];
    let rr = r, cc = c;
    for (let s = 0; s < 100000; s++) {
      const k = pred[rr * W + cc];
      if (k < 0) break;
      rr -= NB[k][0]; cc -= NB[k][1];
      route.push([rr, cc]);
    }
    const step = Math.max(1, Math.floor(route.length / 200));
    const slim = route.filter((_, j) => j % step === 0 || j === route.length - 1);
    picks.push({ r, c, value: minutes[i], elevation: z[i], route: slim });
    if (picks.length === 10) break;
  }
  self.postMessage({ done: true, minutes, stats, tops: picks, ms: performance.now() - t0 }, [minutes.buffer]);
};
