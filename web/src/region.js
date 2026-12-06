// "Draw your own region": draw a polygon anywhere in the US, tweak the walking model,
// and recompute hiking time in the browser from the per-state model.tif files.
import Draw, { createBox } from 'ol/interaction/Draw.js';
import VectorLayer from 'ol/layer/Vector.js';
import VectorSource from 'ol/source/Vector.js';
import ImageLayer from 'ol/layer/Image.js';
import Static from 'ol/source/ImageStatic.js';
import Feature from 'ol/Feature.js';
import Point from 'ol/geom/Point.js';
import Polygon from 'ol/geom/Polygon.js';
import LineString from 'ol/geom/LineString.js';
import { Style, Stroke, Fill } from 'ol/style.js';
import { fromLonLat, toLonLat } from 'ol/proj.js';
import { getArea } from 'ol/sphere.js';
import { boundingExtent } from 'ol/extent.js';

const MAX_KM2 = 60000;
const MAX_CELLS = 3_000_000;
const BUFFER_M = 40000;   // roads this far outside the drawn region still count (as in the pipeline)
const R = 6378137;
export const DEFAULT_PARAMS = { sources: 8, trails: 1, pace: 100, offTrail: 100 };

export function initRegion(ctx) {
  const { map, $, S } = ctx;
  const outline = new VectorLayer({
    source: new VectorSource(),
    style: new Style({ stroke: new Stroke({ color: '#ffd54f', width: 2.5, lineDash: [6, 4] }), fill: new Fill({ color: 'rgba(0,0,0,0)' }) }),
    zIndex: 5,
  });
  map.addLayer(outline);
  let image = null;
  let draw = null;
  const R_ = { active: false, ring: null, params: { ...DEFAULT_PARAMS }, grid: null, result: null, key: null, worker: null, selected: null };

  // ---------------------------------------------------------------- drawing
  function startDraw(type = 'Polygon') {
    stopDraw();
    $('#draw-bar').classList.remove('hidden');
    document.querySelectorAll('#draw-bar [data-shape]').forEach((b) => b.classList.toggle('on', b.dataset.shape === type));
    ctx.hidePopup();
    draw = new Draw({
      source: new VectorSource(),
      type: type === 'Box' ? 'Circle' : 'Polygon',
      geometryFunction: type === 'Box' ? createBox() : undefined,
      style: new Style({ stroke: new Stroke({ color: '#ffd54f', width: 2.5 }), fill: new Fill({ color: 'rgba(255,213,79,0.12)' }) }),
    });
    draw.on('drawend', (e) => {
      const ring = e.feature.getGeometry().getCoordinates()[0].map((c) => toLonLat(c).map((v) => +v.toFixed(4)));
      stopDraw();
      ctx.go(`region/${encodeRing(ring)}/${encodeParams(R_.params)}`);
    });
    map.addInteraction(draw);
  }
  function stopDraw() {
    if (draw) map.removeInteraction(draw);
    draw = null;
    $('#draw-bar').classList.add('hidden');
  }
  $('#draw-btn').onclick = () => startDraw('Polygon');
  document.querySelectorAll('#draw-bar [data-shape]').forEach((b) => (b.onclick = () => startDraw(b.dataset.shape)));
  $('#draw-cancel').onclick = stopDraw;
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && draw) stopDraw();
    if ((e.key === 'Backspace' || e.key === 'Delete') && draw) draw.removeLastPoint();
  });

  // ---------------------------------------------------------------- hash <-> state
  function encodeRing(ring) {
    return ring.slice(0, -1).map(([x, y]) => `${x},${y}`).join('~');
  }
  function decodeRing(s) {
    const pts = s.split('~').map((p) => p.split(',').map(Number)).filter((p) => p.length === 2 && p.every(isFinite));
    if (pts.length < 3) return null;
    return [...pts, pts[0]];
  }
  function encodeParams(p) {
    return `s${p.sources}-t${p.trails ? 1 : 0}-p${p.pace}-o${p.offTrail}`;
  }
  function decodeParams(s = '') {
    const p = { ...DEFAULT_PARAMS };
    for (const part of s.split('-')) {
      const k = part[0], v = +part.slice(1);
      if (!isFinite(v)) continue;
      if (k === 's' && [3, 8, 9].includes(v)) p.sources = v;
      if (k === 't') p.trails = v ? 1 : 0;
      if (k === 'p') p.pace = Math.min(150, Math.max(50, v));
      if (k === 'o') p.offTrail = Math.min(200, Math.max(50, v));
    }
    return p;
  }
  function pushHash() {
    history.replaceState(null, '', `#/region/${encodeRing(R_.ring)}/${encodeParams(R_.params)}`);
  }

  // ---------------------------------------------------------------- panel
  function renderControls() {
    const p = R_.params;
    document.querySelectorAll('#r-sources button').forEach((b) => b.classList.toggle('on', +b.dataset.v === p.sources));
    $('#r-trails').checked = !!p.trails;
    $('#r-pace').value = p.pace;
    $('#r-pace-v').textContent = `${p.pace}%`;
    $('#r-off').value = p.offTrail;
    $('#r-off-v').textContent = p.offTrail === 100 ? 'normal' : p.offTrail > 100 ? `${(p.offTrail / 100).toFixed(1)}× harder` : `${(100 / p.offTrail).toFixed(1)}× easier`;
  }
  let debounce = null;
  function paramsChanged() {
    renderControls();
    pushHash();
    clearTimeout(debounce);
    debounce = setTimeout(compute, 250);
  }
  document.querySelectorAll('#r-sources button').forEach((b) => (b.onclick = () => { R_.params.sources = +b.dataset.v; paramsChanged(); }));
  $('#r-trails').onchange = (e) => { R_.params.trails = e.target.checked ? 1 : 0; paramsChanged(); };
  $('#r-pace').oninput = (e) => { R_.params.pace = +e.target.value; paramsChanged(); };
  $('#r-off').oninput = (e) => { R_.params.offTrail = +e.target.value; paramsChanged(); };
  $('#r-redraw').onclick = () => startDraw('Polygon');
  $('#r-exit').onclick = () => ctx.go('');
  $('#r-share').onclick = async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      $('#r-share').textContent = 'Link copied';
    } catch {
      prompt('Copy this link', location.href);
    }
    setTimeout(() => ($('#r-share').textContent = 'Copy link'), 1500);
  };
  const status = (html) => ($('#region-status').innerHTML = html);

  // ---------------------------------------------------------------- enter / exit
  async function enter(ringStr, paramStr) {
    const ring = decodeRing(ringStr || '');
    if (!ring) return ctx.go('');
    R_.active = true;
    R_.params = decodeParams(paramStr);
    renderControls();
    $('#region-panel').classList.remove('hidden');
    document.querySelector('.controls').classList.add('hidden');
    const key = ringStr;
    const poly = new Polygon([ring.map((c) => fromLonLat(c))]);
    const km2 = getArea(poly) / 1e6;
    $('#region-area').textContent = ctx.fmtArea(km2);
    outline.getSource().clear();
    outline.getSource().addFeature(new Feature(poly));
    if (key !== R_.key) {
      R_.key = key;
      R_.ring = ring;
      R_.grid = null;
      R_.result = null;
      map.getView().fit(poly.getExtent(), { padding: [60, 60, 60, 60], duration: 400 });
    }
    if (km2 > MAX_KM2) {
      status(`<b>That region is too large</b> (${ctx.fmtArea(km2)}). Please draw one under ${ctx.fmtArea(MAX_KM2)}. The state maps already cover larger areas.`);
      clearResult();
      return;
    }
    await compute();
  }
  function exit() {
    if (!R_.active) return;
    R_.active = false;
    R_.key = null;
    R_.worker?.terminate();
    R_.worker = null;
    stopDraw();
    clearResult();
    outline.getSource().clear();
    $('#region-panel').classList.add('hidden');
    document.querySelector('.controls').classList.remove('hidden');
  }
  function clearResult() {
    if (image) { map.removeLayer(image); image = null; }
    ctx.pointLayer.getSource().clear();
    ctx.routeLayer.getSource().clear();
    $('#legend').classList.add('hidden');
    $('#list').innerHTML = '';
    $('#list-title').textContent = '';
  }

  // ---------------------------------------------------------------- data
  async function loadGrid(ring) {
    const pts = ring.map((c) => fromLonLat(c));
    const ext0 = boundingExtent(pts);
    const latC = (ring.reduce((a, c) => a + c[1], 0) / ring.length) * (Math.PI / 180);
    const buf = BUFFER_M / Math.cos(latC);
    const ext = [ext0[0] - buf, ext0[1] - buf, ext0[2] + buf, ext0[3] + buf];
    const [w, s] = toLonLat([ext[0], ext[1]]);
    const [e, n] = toLonLat([ext[2], ext[3]]);
    const states = S.index.states.filter((st) => {
      const [bw, bs, be, bn] = st.bbox;
      return bw <= e && be >= w && bs <= n && bn >= s;
    });
    if (!states.length) throw new Error('This region is outside the area covered by the map (US states, DC and Puerto Rico).');
    status(`Loading terrain and roads for ${states.map((x) => x.code).join(', ')}…`);
    const imgs = [];
    for (const st of states) {
      try {
        const tiff = await ctx.tiffFor(st.code, 'model');
        imgs.push(await tiff.getImage());
      } catch (err) {
        console.warn('no model for', st.code, err);
      }
    }
    if (!imgs.length) throw new Error('Model data is not available for this area yet.');
    let res = Math.min(...imgs.map((im) => Math.abs(im.getResolution()[0])));
    let W, H;
    for (;;) {
      W = Math.ceil((ext[2] - ext[0]) / res);
      H = Math.ceil((ext[3] - ext[1]) / res);
      if (W * H <= MAX_CELLS) break;
      res *= 1.2;
    }
    const code = new Int16Array(W * H);
    const elev = new Int16Array(W * H);
    for (const img of imgs) {
      const [ox, oy] = img.getOrigin();
      const [rx, ry] = img.getResolution();
      const iw = img.getWidth(), ih = img.getHeight();
      const ix0 = Math.max(ext[0], ox), ix1 = Math.min(ext[2], ox + iw * rx);
      const iy1 = Math.min(ext[3], oy), iy0 = Math.max(ext[1], oy + ih * ry);
      if (ix0 >= ix1 || iy0 >= iy1) continue;
      const sc0 = Math.max(0, Math.floor((ix0 - ox) / rx)), sc1 = Math.min(iw, Math.ceil((ix1 - ox) / rx));
      const sr0 = Math.max(0, Math.floor((oy - iy1) / -ry)), sr1 = Math.min(ih, Math.ceil((oy - iy0) / -ry));
      const tc0 = Math.round((ox + sc0 * rx - ext[0]) / res), tc1 = Math.round((ox + sc1 * rx - ext[0]) / res);
      const tr0 = Math.round((ext[3] - (oy + sr0 * ry)) / res), tr1 = Math.round((ext[3] - (oy + sr1 * ry)) / res);
      const tw = tc1 - tc0, th = tr1 - tr0;
      if (tw <= 0 || th <= 0) continue;
      const [b1, b2] = await img.readRasters({ window: [sc0, sr0, sc1, sr1], width: tw, height: th, resampleMethod: 'nearest' });
      for (let y = 0; y < th; y++) {
        const ty = tr0 + y;
        if (ty < 0 || ty >= H) continue;
        for (let x = 0; x < tw; x++) {
          const tx = tc0 + x;
          if (tx < 0 || tx >= W) continue;
          const k = y * tw + x;
          if (b1[k] > 0) { code[ty * W + tx] = b1[k]; elev[ty * W + tx] = b2[k]; }
        }
      }
    }
    const rowRes = new Float64Array(H);
    for (let r = 0; r < H; r++) {
      const y = ext[3] - (r + 0.5) * res;
      rowRes[r] = res * Math.cos(Math.atan(Math.sinh(y / R)));
    }
    // polygon mask
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const g = cv.getContext('2d', { willReadFrequently: true });
    g.beginPath();
    pts.forEach(([x, y], i) => (i ? g.lineTo : g.moveTo).call(g, (x - ext[0]) / res, (ext[3] - y) / res));
    g.closePath();
    g.fill();
    const alpha = g.getImageData(0, 0, W, H).data;
    const inside = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) inside[i] = alpha[i * 4 + 3] > 127 ? 1 : 0;
    const km2 = getArea(new Polygon([pts])) / 1e6;
    return { W, H, res, ext, code, elev, rowRes, inside, km2, states: states.map((x) => x.code) };
  }

  // ---------------------------------------------------------------- compute
  let runId = 0;
  async function compute() {
    if (!R_.active) return;
    const id = ++runId;
    try {
      if (!R_.grid) R_.grid = await loadGrid(R_.ring);
    } catch (err) {
      status(`<b>${ctx.escapeHtml(err.message)}</b>`);
      clearResult();
      return;
    }
    if (id !== runId || !R_.active) return;
    const g = R_.grid;
    R_.worker?.terminate();
    R_.worker = new Worker(new URL('./region-worker.js', import.meta.url), { type: 'module' });
    status(`Computing hiking times over ${(g.W * g.H / 1e6).toFixed(1)} M cells…`);
    const p = R_.params;
    const sepMeters = Math.min(Math.max(Math.sqrt(g.km2) * 1000 / 12, 500), 25000);
    const result = await new Promise((resolve, reject) => {
      R_.worker.onmessage = (e) => {
        if (e.data.progress != null) status(`Computing… ${Math.round(e.data.progress * 100)}%`);
        if (e.data.done) resolve(e.data);
      };
      R_.worker.onerror = (e) => reject(e);
      R_.worker.postMessage({
        W: g.W, H: g.H, code: g.code, elev: g.elev, rowRes: g.rowRes, inside: g.inside, sepMeters,
        params: { sources: p.sources, trails: !!p.trails, pace: p.pace / 100, offTrail: 100 / p.offTrail },
      });
    }).catch((err) => {
      status(`<b>Computation failed:</b> ${ctx.escapeHtml(err.message || String(err))}`);
      return null;
    });
    if (!result || id !== runId || !R_.active) return;
    R_.result = result;
    R_.selected = null;
    const res = g.res * Math.cos(Math.atan(Math.sinh(((g.ext[1] + g.ext[3]) / 2) / R)));
    status(`${ctx.fmtArea(g.km2)} · ${Math.round(res)} m cells · data from ${g.states.join(', ')} · ${(result.ms / 1000).toFixed(1)} s`);
    render();
  }

  // ---------------------------------------------------------------- render
  function render() {
    const g = R_.grid, rs = R_.result;
    const anc = ctx.anchors(rs.stats.max != null ? rs.stats : { max: 1, median: 0.2, p90: 0.5 });
    const cv = document.createElement('canvas');
    cv.width = g.W; cv.height = g.H;
    const c2 = cv.getContext('2d');
    const im = c2.createImageData(g.W, g.H);
    const d = im.data;
    const U = ctx.UNREACH_COLOR;
    for (let i = 0; i < g.W * g.H; i++) {
      if (!g.inside[i] || g.code[i] <= 0) continue;
      const v = g.code[i] - 1;
      const water = (v & 127) === 0 && (v >> 7) === 0;
      if (water) continue;
      const m = rs.minutes[i];
      const col = isFinite(m) ? ctx.rampAt(ctx.tOf(m, anc)) : U;
      d[i * 4] = col[0]; d[i * 4 + 1] = col[1]; d[i * 4 + 2] = col[2]; d[i * 4 + 3] = Math.round(col[3] * 255);
    }
    c2.putImageData(im, 0, 0);
    if (image) map.removeLayer(image);
    image = new ImageLayer({
      source: new Static({ url: cv.toDataURL(), imageExtent: g.ext, interpolate: false }),
      opacity: +$('#opacity').value,
      zIndex: 1,
    });
    map.addLayer(image);
    ctx.setOverlayLayer(image);

    // legend
    const st = rs.stats;
    $('#legend').innerHTML = st.max == null ? '<div class="note">No road reaches this region.</div>' : `<div class="bar" style="background:${ctx.rampCss()}"></div>
      <div class="ticks"><span>0</span><span>${ctx.fmtTime(anc[1][0])}</span><span>${ctx.fmtTime(anc[2][0])}</span><span>${ctx.fmtTime(anc[3][0])}</span></div>
      <div class="note">Hiking time from the nearest counted road · half the region is within ${ctx.fmtTime(st.median)}</div>
      ${st.unreachable * (R_.grid.km2 / Math.max(st.cells, 1)) >= 2.6 ? `<div class="note"><span class="swatch" style="background:rgba(${U.slice(0, 3)},0.8)"></span>No route on foot: ${ctx.fmtArea(st.unreachable * (R_.grid.km2 / Math.max(st.cells, 1)))}</div>` : ''}`;
    $('#legend').classList.remove('hidden');
    renderList();
    renderPoints();
  }

  function cellLonLat(r, c) {
    const g = R_.grid;
    return toLonLat([g.ext[0] + (c + 0.5) * g.res, g.ext[3] - (r + 0.5) * g.res]);
  }

  function renderList() {
    const list = $('#list');
    list.innerHTML = '';
    $('#list-title').textContent = 'Most remote spots in your region';
    const tops = R_.result.tops;
    if (!tops.length) {
      list.innerHTML = '<li class="muted" style="cursor:default">No reachable spots in this region.</li>';
      return;
    }
    tops.forEach((t, i) => {
      const [lon, lat] = cellLonLat(t.r, t.c);
      const li = document.createElement('li');
      li.className = R_.selected === i ? 'on' : '';
      li.innerHTML = `<div class="rank">${i + 1}</div><div class="val">${ctx.fmtTime(t.value)}</div>
        <div class="sub">${lat.toFixed(4)}, ${lon.toFixed(4)} · ${ctx.fmtElev(t.elevation)}</div>`;
      li.onclick = () => select(i, true);
      list.appendChild(li);
    });
  }

  function renderPoints() {
    const src = ctx.pointLayer.getSource();
    src.clear();
    ctx.routeLayer.getSource().clear();
    R_.result.tops.forEach((t, i) => {
      const [lon, lat] = cellLonLat(t.r, t.c);
      src.addFeature(new Feature({ geometry: new Point(fromLonLat([lon, lat])), rank: i + 1, regionTop: i }));
    });
  }

  async function select(i, fly) {
    R_.selected = i;
    ctx.setSelectedRank(i + 1);
    renderList();
    const t = R_.result.tops[i];
    const route = t.route.map(([r, c]) => fromLonLat(cellLonLat(r, c)));
    ctx.drawRouteCoords(route);
    const [lon, lat] = cellLonLat(t.r, t.c);
    const coord = fromLonLat([lon, lat]);
    if (fly && route.length > 1) map.getView().fit(new LineString(route).getExtent(), { padding: [140, 120, 80, 120], maxZoom: 13, duration: 500 });
    const html = (land) => `<h3>#${i + 1} most remote in your region</h3>
      <div class="big">${ctx.fmtTime(t.value)}</div><div class="muted">hiking time with your settings</div>
      ${land ? ctx.landBadges(land) : ''}
      <table><tr><td>Elevation</td><td>${ctx.fmtElev(t.elevation)}</td></tr>
      ${land?.unit ? `<tr><td>Land</td><td>${ctx.escapeHtml(land.unit)}${land.manager ? ` <span class="muted">(${ctx.escapeHtml(ctx.MANAGERS[land.manager] || land.manager)})</span>` : ''}</td></tr>` : ''}
      ${land === undefined ? '<tr><td>Land</td><td class="muted">looking up…</td></tr>' : ''}</table>
      <div class="muted">${lat.toFixed(5)}, ${lon.toFixed(5)}</div>
      <div class="actions">${ctx.linksHtml(lat.toFixed(5), lon.toFixed(5))}</div>`;
    ctx.showPopup(coord, html(undefined));
    const land = await lookupLand(lat, lon);
    if (R_.selected === i) ctx.showPopup(coord, html(land));
  }

  // land status straight from the PAD-US service (same rules as pipeline/annotate.py)
  const landCache = new Map();
  async function lookupLand(lat, lon) {
    const k = `${lat.toFixed(4)},${lon.toFixed(4)}`;
    if (landCache.has(k)) return landCache.get(k);
    try {
      const u = new URL('https://services.arcgis.com/v01gqwM5QqNysAAi/arcgis/rest/services/Manager_Name_PADUS/FeatureServer/0/query');
      Object.entries({ geometry: `${lon},${lat}`, geometryType: 'esriGeometryPoint', inSR: '4326', spatialRel: 'esriSpatialRelIntersects',
        returnGeometry: 'false', f: 'json', outFields: 'FeatClass,Unit_Nm,Mang_Name,Des_Tp,Pub_Access' }).forEach(([a, b]) => u.searchParams.set(a, b));
      const data = await (await fetch(u)).json();
      const feats = (data.features || []).map((f) => f.attributes);
      const rank = { Fee: 0, Easement: 1, Designation: 2, Proclamation: 3 };
      feats.sort((a, b) => (rank[a.FeatClass] ?? 9) - (rank[b.FeatClass] ?? 9));
      const main = feats[0];
      const owners = feats.filter((a) => a.FeatClass === 'Fee' || a.FeatClass === 'Easement');
      const ar = { OA: 0, UK: 1, RA: 2, XA: 3 };
      let access = (owners.length ? owners : feats).map((a) => a.Pub_Access || 'UK').sort((a, b) => ar[b] - ar[a])[0] || 'UK';
      if (feats.some((a) => a.Mang_Name === 'DOD' && a.Pub_Access === 'XA') || (main?.Mang_Name === 'DOE' && access === 'UK')) access = 'XA';
      const land = main ? {
        unit: main.Unit_Nm, manager: main.Mang_Name, access,
        military: feats.some((a) => ['DOD', 'DOE'].includes(a.Mang_Name) || a.Des_Tp === 'MIL'),
        wilderness: feats.some((a) => ['WA', 'WSA'].includes(a.Des_Tp)),
      } : { unit: null, access: 'UK' };
      landCache.set(k, land);
      return land;
    } catch {
      return null;
    }
  }

  // value under the pointer / on click
  function valueAt(coord) {
    const g = R_.grid, rs = R_.result;
    if (!g || !rs) return undefined;
    const c = Math.floor((coord[0] - g.ext[0]) / g.res);
    const r = Math.floor((g.ext[3] - coord[1]) / g.res);
    if (r < 0 || c < 0 || r >= g.H || c >= g.W) return undefined;
    const i = r * g.W + c;
    if (!g.inside[i] || g.code[i] <= 0) return undefined;
    const v = g.code[i] - 1;
    if ((v & 127) === 0 && (v >> 7) === 0) return undefined;
    return rs.minutes[i];
  }

  // steepest descent on the computed field (approximate route from any clicked spot)
  function traceFrom(coord) {
    const g = R_.grid, rs = R_.result;
    let c = Math.floor((coord[0] - g.ext[0]) / g.res);
    let r = Math.floor((g.ext[3] - coord[1]) / g.res);
    const out = [coord];
    for (let s = 0; s < 50000; s++) {
      const cur = rs.minutes[r * g.W + c];
      if (!(cur > 0)) break;
      let best = cur, br = -1, bc = -1;
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
        if (!dr && !dc) continue;
        const rr = r + dr, cc = c + dc;
        if (rr < 0 || cc < 0 || rr >= g.H || cc >= g.W) continue;
        const v = rs.minutes[rr * g.W + cc];
        if (v < best) { best = v; br = rr; bc = cc; }
      }
      if (br < 0) break;
      r = br; c = bc;
      out.push([g.ext[0] + (c + 0.5) * g.res, g.ext[3] - (r + 0.5) * g.res]);
    }
    return out;
  }

  function onClick(evt) {
    const f = map.forEachFeatureAtPixel(evt.pixel, (x) => x, { layerFilter: (l) => l === ctx.pointLayer });
    if (f && f.get('regionTop') != null) return select(f.get('regionTop'), false);
    const v = valueAt(evt.coordinate);
    if (v === undefined) return ctx.hidePopup();
    const [lon, lat] = toLonLat(evt.coordinate);
    R_.selected = null;
    ctx.setSelectedRank(null);
    renderList();
    ctx.routeLayer.getSource().clear();
    ctx.showPopup(evt.coordinate, `<h3>${isFinite(v) ? ctx.fmtTime(v) : 'No route on foot'}</h3>
      <div class="muted">${isFinite(v) ? 'hiking time with your settings' : 'No path on foot from a counted road reaches this spot.'}</div>
      <div class="muted" style="margin-top:6px">${lat.toFixed(5)}, ${lon.toFixed(5)}</div>
      <div class="actions">${isFinite(v) && v > 0 ? '<button class="btn primary" id="route-btn">Show route</button>' : ''}${ctx.linksHtml(lat.toFixed(5), lon.toFixed(5))}</div>`);
    const btn = $('#route-btn');
    if (btn) btn.onclick = () => {
      const coords = traceFrom(evt.coordinate);
      ctx.drawRouteCoords(coords);
      btn.textContent = 'Route shown';
      btn.disabled = true;
    };
  }

  return {
    get active() { return R_.active; },
    enter, exit, onClick, valueAt, startDraw,
  };
}
