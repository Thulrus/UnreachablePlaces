import 'ol/ol.css';
import './style.css';
import Map from 'ol/Map.js';
import View from 'ol/View.js';
import TileLayer from 'ol/layer/Tile.js';
import WebGLTileLayer from 'ol/layer/WebGLTile.js';
import VectorLayer from 'ol/layer/Vector.js';
import VectorSource from 'ol/source/Vector.js';
import XYZ from 'ol/source/XYZ.js';
import GeoTIFF from 'ol/source/GeoTIFF.js';
import GeoJSON from 'ol/format/GeoJSON.js';
import Feature from 'ol/Feature.js';
import Point from 'ol/geom/Point.js';
import LineString from 'ol/geom/LineString.js';
import { Style, Fill, Stroke, Circle, Text } from 'ol/style.js';
import { fromLonLat, toLonLat, transformExtent } from 'ol/proj.js';
import { ScaleLine, defaults as defaultControls } from 'ol/control.js';
import { fromUrl } from 'geotiff';
import { aboutHtml } from './about.js';
import { initRegion } from './region.js';

const DATA = `${import.meta.env.BASE_URL}data/`;
const $ = (s) => document.querySelector(s);

// ------------------------------------------------------------------ state
const S = {
  index: null,
  code: null,
  metric: 'hike',
  network: 'roads',
  imperial: localStorage.getItem('units') !== 'metric',
  summary: null,
  summaries: {},
  selected: null,
};
const bandKey = () => (S.metric === 'trip' ? 'trip' : `${S.metric}_${S.network}`);
const bandMeta = (k = bandKey()) => S.index.meta.bands[k];

// ------------------------------------------------------------------ formatting
function fmtTime(min) {
  if (min == null || !isFinite(min)) return '—';
  if (min < 1) return '< 1 min';
  const total = Math.round(min);
  if (total < 60) return `${total} min`;
  const h = Math.floor(total / 60);
  const m = total - h * 60;
  if (h < 48) return m ? `${h} h ${m} min` : `${h} h`;
  return `${(min / 1440).toFixed(1)} days`;
}
function fmtDist(m) {
  if (m == null || !isFinite(m)) return '—';
  if (S.imperial) {
    const mi = m / 1609.344;
    return mi < 0.2 ? `${Math.round(m * 3.28084)} ft` : `${mi.toFixed(mi < 10 ? 2 : 1)} mi`;
  }
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10000 ? 2 : 1)} km`;
}
function fmtKm(km) {
  return S.imperial ? `${(km / 1.609344).toFixed(1)} mi` : `${km.toFixed(1)} km`;
}
function fmtElev(m) {
  return S.imperial ? `${Math.round(m * 3.28084).toLocaleString()} ft` : `${Math.round(m).toLocaleString()} m`;
}
const fmtVal = (v, k = bandKey()) => (bandMeta(k).unit === 'min' ? fmtTime(v) : fmtDist(v));
const decode = (raw, k = bandKey()) => (raw - 1) * bandMeta(k).scale;
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const MANAGERS = {
  BLM: 'Bureau of Land Management', USFS: 'US Forest Service', NPS: 'National Park Service',
  FWS: 'US Fish & Wildlife Service', DOD: 'Department of Defense', BOR: 'Bureau of Reclamation',
  BIA: 'Bureau of Indian Affairs', TRIB: 'Tribal land', DOE: 'Department of Energy', SDNR: 'State natural resources',
  SPR: 'State parks', SLB: 'State land board', SFW: 'State fish & wildlife', SDC: 'State conservation',
  NGO: 'Non-profit', PVT: 'Private', UNK: 'Unknown', CITY: 'City', CNTY: 'County', OTHF: 'Other federal',
  NOAA: 'NOAA', ARS: 'Agricultural Research Service', USACE: 'Army Corps of Engineers', NRCS: 'NRCS',
  JNT: 'Joint', REG: 'Regional agency', OTHS: 'Other state', SDOL: 'State lands', TVA: 'Tennessee Valley Authority',
};
const ACCESS = { OA: ['Open access', 'open'], RA: ['Restricted access', 'restricted'], XA: ['Closed to public', 'closed'], UK: ['Access unknown', ''] };

function landBadges(land) {
  if (!land) return '';
  const b = [];
  if (land.military) b.push('<span class="badge closed">Military / restricted site</span>');
  const [label, cls] = ACCESS[land.access] || ACCESS.UK;
  if (land.unit || land.access !== 'UK') b.push(`<span class="badge ${cls}">${label}</span>`);
  if (land.wilderness) b.push('<span class="badge wild">Wilderness</span>');
  return b.length ? `<div class="badges">${b.join('')}</div>` : '';
}
function nearText(p) {
  if (!p.near) return '';
  const dir = p.near.bearing ? `${p.near.bearing} of` : 'at';
  return `${fmtKm(p.near.km)} ${dir} ${escapeHtml(p.near.name)}`;
}

// ------------------------------------------------------------------ colour ramp
const RAMP = [
  [0.0, [255, 255, 210, 0.0]],
  [0.12, [255, 230, 140, 0.35]],
  [0.3, [254, 178, 76, 0.55]],
  [0.5, [244, 109, 67, 0.7]],
  [0.7, [215, 48, 39, 0.8]],
  [0.85, [140, 20, 90, 0.88]],
  [1.0, [45, 8, 70, 0.95]],
];
const UNREACH_COLOR = [110, 90, 255, 0.55];
const rampCss = () => `linear-gradient(90deg, ${RAMP.map(([t, c]) => `rgba(${c[0]},${c[1]},${c[2]},${Math.max(c[3], 0.15)}) ${t * 100}%`).join(',')})`;

// value -> ramp position, piecewise linear through median / p90 / max so every state uses its full range
function anchors(stats) {
  const max = Math.max(stats.max || 1, 1e-6);
  const med = Math.min(Math.max(stats.median || max * 0.2, max * 0.02), max * 0.9);
  const p90 = Math.min(Math.max(stats.p90 || max * 0.5, med * 1.01), max * 0.98);
  return [[0, 0], [med, 0.18], [p90, 0.5], [max, 1]];
}
function valueAt(t, anc) {
  for (let i = 1; i < anc.length; i++) {
    const [v0, t0] = anc[i - 1];
    const [v1, t1] = anc[i];
    if (t <= t1) return v0 + ((t - t0) / (t1 - t0)) * (v1 - v0);
  }
  return anc[anc.length - 1][0];
}
function tOf(v, anc) {
  for (let i = 1; i < anc.length; i++) {
    const [v0, t0] = anc[i - 1];
    const [v1, t1] = anc[i];
    if (v <= v1) return t0 + ((v - v0) / Math.max(v1 - v0, 1e-9)) * (t1 - t0);
  }
  return 1;
}
function rampAt(t) {
  for (let i = 1; i < RAMP.length; i++) {
    const [t1, c1] = RAMP[i];
    if (t <= t1) {
      const [t0, c0] = RAMP[i - 1];
      const u = (t - t0) / (t1 - t0);
      return c0.map((x, j) => x + (c1[j] - x) * u);
    }
  }
  return RAMP[RAMP.length - 1][1];
}
function rasterStyle(stats, k) {
  const anc = anchors(stats);
  const scale = bandMeta(k).scale;
  const stops = [];
  let last = -Infinity;
  for (const [t, c] of RAMP) {
    let raw = valueAt(t, anc) / scale + 1;
    if (raw <= last) raw = last + 1e-3;
    last = raw;
    stops.push(raw, c);
  }
  return {
    color: ['case',
      ['==', ['band', 1], 0], [0, 0, 0, 0],
      ['==', ['band', 1], S.index.meta.unreachable_value], UNREACH_COLOR,
      ['interpolate', ['linear'], ['band', 1], ...stops]],
  };
}

// ------------------------------------------------------------------ map
const BASEMAPS = {
  topo: new XYZ({ url: 'https://{a-c}.tile.opentopomap.org/{z}/{x}/{y}.png', maxZoom: 17, crossOrigin: 'anonymous',
    attributions: 'Map: © <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA), © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' }),
  sat: new XYZ({ url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', maxZoom: 19, crossOrigin: 'anonymous',
    attributions: 'Imagery © Esri, Maxar, Earthstar Geographics' }),
  streets: new XYZ({ url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', maxZoom: 19, crossOrigin: 'anonymous',
    attributions: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' }),
};
const base = new TileLayer({ source: BASEMAPS.topo, className: 'basemap' });
let raster = null;
const stateSource = new VectorSource();
const statesLayer = new VectorLayer({ source: stateSource, style: stateStyle });
const outlineLayer = new VectorLayer({
  source: new VectorSource(),
  style: new Style({ stroke: new Stroke({ color: 'rgba(30,20,45,0.9)', width: 2 }) }),
});
const routeLayer = new VectorLayer({
  source: new VectorSource(),
  style: [
    new Style({ stroke: new Stroke({ color: 'rgba(255,255,255,0.95)', width: 6 }) }),
    new Style({ stroke: new Stroke({ color: '#c2185b', width: 3, lineDash: [8, 6] }) }),
  ],
});
const pointLayer = new VectorLayer({ source: new VectorSource(), style: pointStyle, zIndex: 10 });

const map = new Map({
  target: 'map',
  layers: [base, outlineLayer, statesLayer, routeLayer, pointLayer],
  view: new View({ center: fromLonLat([-98.5, 39.5]), zoom: 4, maxZoom: 17 }),
  controls: defaultControls({ rotate: false }).extend([new ScaleLine({ units: S.imperial ? 'us' : 'metric' })]),
});
const scaleLine = map.getControls().getArray().find((c) => c instanceof ScaleLine);

function pointStyle(f) {
  const sel = f.get('regionTop') != null ? S.regionRank === f.get('rank') : S.selected && f.get('rank') === S.selected.rank && !f.get('click');
  if (f.get('click')) {
    return new Style({ image: new Circle({ radius: 6, fill: new Fill({ color: '#fff' }), stroke: new Stroke({ color: '#c2185b', width: 3 }) }) });
  }
  if (f.get('end')) {
    return new Style({ image: new Circle({ radius: 5, fill: new Fill({ color: '#c2185b' }), stroke: new Stroke({ color: '#fff', width: 2 }) }) });
  }
  return new Style({
    image: new Circle({
      radius: sel ? 13 : 11,
      fill: new Fill({ color: f.get('rank') === 1 ? '#c2185b' : '#2b2238' }),
      stroke: new Stroke({ color: sel ? '#ffd54f' : '#fff', width: sel ? 3 : 2 }),
    }),
    text: new Text({ text: String(f.get('rank')), fill: new Fill({ color: '#fff' }), font: '700 12px system-ui, sans-serif' }),
  });
}

function nationalColor(code) {
  const s = S.index.states.find((x) => x.code === code);
  const b = s?.bands[bandKey()];
  if (!b || b.max == null) return 'rgba(80,80,90,0.4)';
  const vals = S.index.states.map((x) => x.bands[bandKey()]?.max).filter((v) => v != null).sort((a, b) => a - b);
  // rank-based colouring: states differ by orders of magnitude (Alaska vs. New Jersey)
  const t = vals.length > 1 ? vals.indexOf(b.max) / (vals.length - 1) : 1;
  for (let i = 1; i < RAMP.length; i++) {
    const [t1, c1] = RAMP[i];
    if (t <= t1) {
      const [t0, c0] = RAMP[i - 1];
      const u = (t - t0) / (t1 - t0);
      const c = c0.map((x, j) => x + (c1[j] - x) * u);
      return `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${0.35 + 0.55 * t})`;
    }
  }
  return 'rgba(45,8,70,0.9)';
}
function stateStyle(f) {
  if (S.code) return null;
  const hover = f.get('code') === hovered;
  return new Style({
    fill: new Fill({ color: nationalColor(f.get('code')) }),
    stroke: new Stroke({ color: hover ? '#ffd54f' : 'rgba(255,255,255,0.7)', width: hover ? 2.5 : 0.8 }),
  });
}

// ------------------------------------------------------------------ loading data
async function getJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return r.json();
}
const tiffCache = {};
function tiffFor(code, k) {
  const url = `${DATA}${code}/${k}.tif`;
  if (!tiffCache[url]) tiffCache[url] = fromUrl(new URL(url, location.href).href);
  return tiffCache[url];
}

function stateExtent(s) {
  let [w, so, e, n] = s.bbox;
  if (e < w) e += 360; // Alaska
  return transformExtent([w, so, e, n], 'EPSG:4326', 'EPSG:3857');
}

// ------------------------------------------------------------------ rendering
function renderControls() {
  document.querySelectorAll('#metric button').forEach((b) => b.classList.toggle('on', b.dataset.v === S.metric));
  document.querySelectorAll('#network button').forEach((b) => b.classList.toggle('on', b.dataset.v === S.network));
  $('#network-field').classList.toggle('disabled', S.metric === 'trip');
  $('#state-select').value = S.code || '';
  $('#units-btn').textContent = `Units: ${S.imperial ? 'miles' : 'km'}`;
}

function renderLegend() {
  const el = $('#legend');
  if (!S.code || !S.summary) {
    el.innerHTML = `<div class="bar" style="background:${rampCss()}"></div>
      <div class="ticks"><span>less remote</span><span>most remote state</span></div>
      <div class="note">States ranked by their single most remote spot.</div>`;
    el.classList.remove('hidden');
    return;
  }
  const b = S.summary.bands[bandKey()];
  const anc = anchors(b);
  const unr = b.unreachable_km2 > 0
    ? `<div class="note"><span class="swatch" style="background:rgba(${UNREACH_COLOR.slice(0, 3)},0.8)"></span>No land route (islands, enclosed areas): ${fmtArea(b.unreachable_km2)}</div>`
    : '';
  el.innerHTML = `<div class="bar" style="background:${rampCss()}"></div>
    <div class="ticks"><span>0</span><span>${fmtVal(anc[1][0])}</span><span>${fmtVal(anc[2][0])}</span><span>${fmtVal(anc[3][0])}</span></div>
    <div class="note">${escapeHtml(b.label)} · half the state is within ${fmtVal(b.median)}</div>${unr}`;
  el.classList.remove('hidden');
}
function fmtArea(km2) {
  return S.imperial ? `${Math.round(km2 / 2.58999).toLocaleString()} sq mi` : `${Math.round(km2).toLocaleString()} km²`;
}

function renderList() {
  const list = $('#list');
  list.innerHTML = '';
  if (!S.code) {
    $('#list-title').textContent = `States by most remote spot · ${bandMeta().label.toLowerCase()}`;
    const rows = S.index.states.filter((s) => s.bands[bandKey()]?.max != null)
      .sort((a, b) => b.bands[bandKey()].max - a.bands[bandKey()].max);
    rows.forEach((s, i) => {
      const t = s.bands[bandKey()].top;
      const li = document.createElement('li');
      li.innerHTML = `<div class="rank">${i + 1}</div><div class="val">${escapeHtml(s.name)} · ${fmtVal(s.bands[bandKey()].max)}</div>
        <div class="sub">${t ? nearText(t) : ''}</div>${landBadges(t?.land)}`;
      li.onclick = () => go(s.code);
      li.onmouseenter = () => { hovered = s.code; statesLayer.changed(); };
      li.onmouseleave = () => { hovered = null; statesLayer.changed(); };
      list.appendChild(li);
    });
    return;
  }
  const b = S.summary.bands[bandKey()];
  $('#list-title').textContent = `Most remote spots in ${S.summary.name}`;
  b.top.forEach((p) => {
    const li = document.createElement('li');
    li.className = S.selected?.rank === p.rank ? 'on' : '';
    const extra = S.metric === 'hike' ? ` · ${fmtDist(p.all[`dist_${S.network}`])} straight line` : S.metric === 'dist' ? ` · ${fmtTime(p.all[`hike_${S.network}`])} on foot` : '';
    li.innerHTML = `<div class="rank">${p.rank}</div><div class="val">${fmtVal(p.value)}<span class="muted" style="font-weight:400;font-size:12.5px">${extra}</span></div>
      <div class="sub">${nearText(p) || `${p.lat.toFixed(4)}, ${p.lon.toFixed(4)}`}${p.land?.unit ? ` · ${escapeHtml(p.land.unit)}` : ''}</div>${landBadges(p.land)}`;
    li.onclick = () => selectTop(p, true);
    list.appendChild(li);
  });
  if (!b.top.length) list.innerHTML = '<li class="muted" style="cursor:default">No data for this measure.</li>';
}

function renderPoints() {
  const src = pointLayer.getSource();
  src.clear();
  routeLayer.getSource().clear();
  if (!S.code || !S.summary) return;
  for (const p of S.summary.bands[bandKey()].top) {
    const f = new Feature({ geometry: new Point(fromLonLat([p.lon, p.lat])), rank: p.rank, top: p });
    src.addFeature(f);
  }
  if (S.selected) drawRoute(S.selected.route);
}

function drawRoute(route, extraPoints = []) {
  const src = routeLayer.getSource();
  src.clear();
  pointLayer.getSource().getFeatures().filter((f) => f.get('end') || f.get('click')).forEach((f) => pointLayer.getSource().removeFeature(f));
  if (!route || route.length < 2) return;
  const coords = route.map(([lat, lon]) => fromLonLat([lon, lat]));
  src.addFeature(new Feature(new LineString(coords)));
  pointLayer.getSource().addFeature(new Feature({ geometry: new Point(coords[coords.length - 1]), end: true }));
  extraPoints.forEach((c) => pointLayer.getSource().addFeature(new Feature({ geometry: new Point(c), click: true })));
}

function setRaster() {
  if (raster) { map.removeLayer(raster); raster.dispose?.(); raster = null; }
  if (!S.code || !S.summary) return;
  const k = bandKey();
  const source = new GeoTIFF({
    sources: [{ url: `${DATA}${S.code}/${k}.tif`, nodata: 0 }],
    normalize: false,
    interpolate: false,
    transition: 0,
  });
  raster = new WebGLTileLayer({ source, style: rasterStyle(S.summary.bands[k], k), opacity: +$('#opacity').value });
  map.getLayers().insertAt(1, raster);
}

// ------------------------------------------------------------------ popup
const popup = $('#popup');
let popupCoord = null;
function showPopup(coord, html) {
  popupCoord = coord;
  popup.innerHTML = `<button class="close" aria-label="Close">×</button>${html}`;
  popup.classList.remove('hidden');
  popup.querySelector('.close').onclick = hidePopup;
  placePopup();
}
function hidePopup() {
  popup.classList.add('hidden');
  popupCoord = null;
}
function placePopup() {
  if (!popupCoord) return;
  const px = map.getPixelFromCoordinate(popupCoord);
  if (!px) return;
  popup.style.left = `${px[0]}px`;
  popup.style.top = `${px[1]}px`;
  const below = px[1] - popup.offsetHeight - 24 < 0;
  popup.classList.toggle('below', below);
  // keep it horizontally inside the map
  const half = popup.offsetWidth / 2;
  const mw = map.getTargetElement().clientWidth;
  const shift = Math.min(Math.max(px[0], half + 8), mw - half - 8) - px[0];
  popup.style.setProperty('--shift', `${shift}px`);
}
map.on('postrender', placePopup);

function linksHtml(lat, lon) {
  return `<a class="btn" target="_blank" rel="noopener" href="https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=14/${lat}/${lon}">OpenStreetMap</a>
    <a class="btn" target="_blank" rel="noopener" href="https://www.google.com/maps/@${lat},${lon},14z/data=!3m1!1e3">Google satellite</a>
    <a class="btn" target="_blank" rel="noopener" href="https://caltopo.com/map.html#ll=${lat},${lon}&z=14&b=mbt">CalTopo</a>`;
}

function topPopupHtml(p) {
  const n = S.network;
  const rows = [
    ['On foot', fmtTime(p.all[`hike_${n}`])],
    ['Straight line', fmtDist(p.all[`dist_${n}`])],
    ['From a town', fmtTime(p.all.trip)],
    ['Elevation', fmtElev(p.elevation_m)],
    ['Land cover', escapeHtml(p.landcover)],
  ];
  if (p.near) rows.push(['Nearest named', `${fmtKm(p.near.km)} ${p.near.bearing ? p.near.bearing + ' of' : 'at'} ${escapeHtml(p.near.name)} <span class="muted">(${escapeHtml(p.near.kind.replace('_', ' '))})</span>`]);
  if (p.town) rows.push(['Nearest town', `${escapeHtml(p.town.name)}, ${fmtKm(p.town.km)}`]);
  if (p.land?.unit) rows.push(['Land', `${escapeHtml(p.land.unit)}${p.land.manager ? ` <span class="muted">(${escapeHtml(MANAGERS[p.land.manager] || p.land.manager)})</span>` : ''}`]);
  else if (p.land) rows.push(['Land', '<span class="muted">Not in PAD-US (likely private or state land)</span>']);
  return `<h3>#${p.rank} most remote in ${escapeHtml(S.summary.name)}</h3>
    <div class="big">${fmtVal(p.value)}</div><div class="muted">${escapeHtml(bandMeta().label.toLowerCase())}</div>
    ${landBadges(p.land)}
    <table>${rows.map(([a, b]) => `<tr><td>${a}</td><td>${b}</td></tr>`).join('')}</table>
    <div class="muted">${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}</div>
    <div class="actions">${linksHtml(p.lat, p.lon)}</div>`;
}

function selectTop(p, fly) {
  S.selected = p;
  renderList();
  pointLayer.changed();
  drawRoute(p.route);
  const c = fromLonLat([p.lon, p.lat]);
  if (fly) {
    const ext = routeLayer.getSource().getExtent();
    const view = map.getView();
    if (ext && isFinite(ext[0])) {
      view.fit(ext, { padding: [140, 120, 80, 120], maxZoom: 12, duration: 600 });
    } else {
      view.animate({ center: c, zoom: Math.max(view.getZoom(), 11), duration: 600 });
    }
  }
  showPopup(c, topPopupHtml(p));
}

// click anywhere: read the raster value; offer a route by descending the field
async function clickRaster(evt) {
  if (!raster) return;
  const data = raster.getData(evt.pixel);
  if (!data || !data[0]) { hidePopup(); return; }
  const raw = data[0];
  const [lon, lat] = toLonLat(evt.coordinate);
  const k = bandKey();
  const v = raw === S.index.meta.unreachable_value ? null : decode(raw);
  const what = k === 'trip' ? 'from the nearest town (drive + hike)' : k.startsWith('dist') ? 'to the nearest road' : 'on foot from the nearest road';
  const html = `<h3>${v == null ? 'No land route' : fmtVal(v)}</h3>
    <div class="muted">${v == null ? 'No path on foot from a road reaches this spot (island or enclosed by water).' : escapeHtml(what)}</div>
    <div class="muted" style="margin-top:6px">${lat.toFixed(5)}, ${lon.toFixed(5)}</div>
    <div class="actions">${v != null && v > 0 ? '<button class="btn primary" id="route-btn">Show route</button>' : ''}${linksHtml(lat.toFixed(5), lon.toFixed(5))}</div>`;
  S.selected = null;
  renderList();
  pointLayer.changed();
  drawRoute(null);
  showPopup(evt.coordinate, html);
  const btn = $('#route-btn');
  if (btn) btn.onclick = async () => {
    btn.textContent = 'Tracing…';
    try {
      const { coords, complete } = await traceRoute(evt.coordinate, k, v);
      routeLayer.getSource().clear();
      if (coords.length > 1) {
        routeLayer.getSource().addFeature(new Feature(new LineString(coords)));
        pointLayer.getSource().addFeature(new Feature({ geometry: new Point(coords[coords.length - 1]), end: true }));
      }
      const ext = routeLayer.getSource().getExtent();
      if (coords.length > 1 && isFinite(ext[0])) {
        map.getView().fit(ext, { padding: [200, 80, 60, 80], maxZoom: 13, duration: 500 });
      }
      btn.textContent = complete ? 'Route shown' : 'Route (partial)';
      btn.disabled = true;
    } catch (e) {
      console.error(e);
      btn.textContent = 'Route failed';
    }
  };
}

// Steepest descent on the full-resolution field approximates the least-cost path.
async function traceRoute(coord, k, value) {
  const tiff = await tiffFor(S.code, k);
  const img = await tiff.getImage();
  const [ox, oy] = img.getOrigin();
  const [rx, ry] = img.getResolution();
  const W = img.getWidth();
  const H = img.getHeight();
  const lat = toLonLat(coord)[1];
  const ground = Math.abs(rx) * Math.cos((lat * Math.PI) / 180);
  const unit = bandMeta(k).unit;
  const km = unit === 'min' ? (value / 60) * (k === 'trip' ? 80 : 6.5) : (value / 1000) * 1.3;
  const rad = Math.min(Math.ceil((km * 1000) / ground) + 4, 600);
  const col = Math.floor((coord[0] - ox) / rx);
  const row = Math.floor((coord[1] - oy) / ry);
  const c0 = Math.max(col - rad, 0), r0 = Math.max(row - rad, 0);
  const c1 = Math.min(col + rad + 1, W), r1 = Math.min(row + rad + 1, H);
  const [band] = await img.readRasters({ window: [c0, r0, c1, r1], samples: [0] });
  const w = c1 - c0, h = r1 - r0;
  let r = row - r0, c = col - c0;
  const coords = [coord];
  const seen = new Set();
  let complete = false;
  for (let step = 0; step < 20000; step++) {
    const cur = band[r * w + c];
    if (cur <= 1) { complete = true; break; }
    let best = cur, br = -1, bc = -1;
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
      if (!dr && !dc) continue;
      const rr = r + dr, cc = c + dc;
      if (rr < 0 || cc < 0 || rr >= h || cc >= w) continue;
      const v = band[rr * w + cc];
      if (v === 0 || v === S.index.meta.unreachable_value) continue;
      // prefer the steepest drop per unit length
      const score = cur - (cur - v) / (dr && dc ? Math.SQRT2 : 1);
      if (v < cur && score < best) { best = score; br = rr; bc = cc; }
    }
    if (br < 0 || seen.has(br * w + bc)) break;
    seen.add(br * w + bc);
    r = br; c = bc;
    coords.push([ox + (c0 + c + 0.5) * rx, oy + (r0 + r + 0.5) * ry]);
  }
  return { coords, complete };
}

// ------------------------------------------------------------------ hover
let hovered = null;
const tip = $('#hover-tip');
map.on('pointermove', (evt) => {
  if (evt.dragging) return;
  if (drawing()) { tip.classList.add('hidden'); return; }
  if (region.active) {
    const v = region.valueAt(evt.coordinate);
    const f = map.forEachFeatureAtPixel(evt.pixel, (f) => f, { layerFilter: (l) => l === pointLayer });
    map.getTargetElement().style.cursor = f ? 'pointer' : '';
    if (v === undefined) { tip.classList.add('hidden'); return; }
    tip.textContent = isFinite(v) ? fmtTime(v) : 'no route on foot';
    tip.style.left = `${evt.pixel[0]}px`;
    tip.style.top = `${evt.pixel[1]}px`;
    tip.classList.remove('hidden');
    return;
  }
  if (!S.code) {
    const f = map.forEachFeatureAtPixel(evt.pixel, (f) => f, { layerFilter: (l) => l === statesLayer });
    const code = f?.get('code') || null;
    if (code !== hovered) { hovered = code; statesLayer.changed(); }
    if (f) {
      const s = S.index.states.find((x) => x.code === code);
      const b = s?.bands[bandKey()];
      tip.innerHTML = `<b>${escapeHtml(f.get('name'))}</b> · ${b?.max != null ? fmtVal(b.max) : 'no data'}`;
      tip.style.left = `${evt.pixel[0]}px`;
      tip.style.top = `${evt.pixel[1]}px`;
      tip.classList.remove('hidden');
    } else tip.classList.add('hidden');
    map.getTargetElement().style.cursor = f ? 'pointer' : '';
    return;
  }
  const f = map.forEachFeatureAtPixel(evt.pixel, (f) => f, { layerFilter: (l) => l === pointLayer });
  map.getTargetElement().style.cursor = f?.get('top') ? 'pointer' : '';
  if (raster) {
    const d = raster.getData(evt.pixel);
    if (d && d[0]) {
      tip.textContent = d[0] === S.index.meta.unreachable_value ? 'no land route' : fmtVal(decode(d[0]));
      tip.style.left = `${evt.pixel[0]}px`;
      tip.style.top = `${evt.pixel[1]}px`;
      tip.classList.remove('hidden');
    } else tip.classList.add('hidden');
  }
});
map.getViewport().addEventListener('mouseleave', () => tip.classList.add('hidden'));

map.on('singleclick', (evt) => {
  if (drawing()) return;
  if (region.active) return region.onClick(evt);
  if (!S.code) {
    const f = map.forEachFeatureAtPixel(evt.pixel, (f) => f, { layerFilter: (l) => l === statesLayer });
    if (f) go(f.get('code'));
    return;
  }
  const f = map.forEachFeatureAtPixel(evt.pixel, (f) => f, { layerFilter: (l) => l === pointLayer });
  if (f?.get('top')) return selectTop(f.get('top'), false);
  clickRaster(evt);
});

// ------------------------------------------------------------------ routing (#/UT/hike/roads)
function go(code, metric = S.metric, network = S.network) {
  const parts = [code || ''];
  if (code) parts.push(metric, network);
  location.hash = `#/${parts.join('/')}`;
}

async function route() {
  const [, code = '', metric, network] = location.hash.split('/');
  if (code === 'region') {
    S.code = null;
    S.summary = null;
    S.selected = null;
    S.regionRank = null;
    hidePopup();
    statesLayer.setVisible(false);
    outlineLayer.getSource().clear();
    setRaster();
    document.title = 'Your region — Unreachable Places';
    $('#state-select').value = '';
    await region.enter(metric, network);
    return;
  }
  region.exit();
  if (['hike', 'dist', 'trip'].includes(metric)) S.metric = metric;
  if (['roads', 'tracks'].includes(network)) S.network = network;
  const newCode = code.toUpperCase();
  const valid = S.index.states.some((s) => s.code === newCode) ? newCode : null;
  const changedState = valid !== S.code;
  S.code = valid;
  S.selected = null;
  hidePopup();
  if (S.code) {
    $('#loading').classList.remove('hidden');
    try {
      S.summary = S.summaries[S.code] || (S.summaries[S.code] = await getJSON(`${DATA}${S.code}/summary.json`));
    } finally {
      $('#loading').classList.add('hidden');
    }
    const st = S.index.states.find((s) => s.code === S.code);
    outlineLayer.getSource().clear();
    const f = stateSource.getFeatures().find((x) => x.get('code') === S.code);
    if (f) outlineLayer.getSource().addFeature(f.clone());
    if (changedState) map.getView().fit(stateExtent(st), { padding: [30, 30, 30, 30], duration: 500 });
    document.title = `${S.summary.name} — Unreachable Places`;
  } else {
    S.summary = null;
    outlineLayer.getSource().clear();
    if (changedState) {
      // whole US incl. Alaska and Hawaii on wide screens, the lower 48 on narrow ones
      const wide = map.getSize()?.[0] > 1000;
      const ext = transformExtent(wide ? [-170, 18, -66, 70] : [-125, 24, -66, 50], 'EPSG:4326', 'EPSG:3857');
      map.getView().fit(ext, { padding: [20, 20, 20, 20], duration: 500 });
    }
    document.title = 'Unreachable Places — the most remote spots in every US state';
  }
  statesLayer.setVisible(!S.code);
  statesLayer.changed();
  renderControls();
  setRaster();
  renderLegend();
  renderList();
  renderPoints();
}

// ------------------------------------------------------------------ controls
function bindSeg(id, fn) {
  document.querySelectorAll(`#${id} button`).forEach((b) => (b.onclick = () => fn(b.dataset.v)));
}
bindSeg('metric', (v) => { S.metric = v; S.code ? go(S.code, v, S.network) : route(); });
bindSeg('network', (v) => { S.network = v; S.code ? go(S.code, S.metric, v) : route(); });
bindSeg('basemap', (v) => {
  base.setSource(BASEMAPS[v]);
  $('#map').dataset.base = v;
  document.querySelectorAll('#basemap button').forEach((b) => b.classList.toggle('on', b.dataset.v === v));
});
$('#opacity').oninput = (e) => { raster?.setOpacity(+e.target.value); overlay?.setOpacity(+e.target.value); };
$('#state-select').onchange = (e) => go(e.target.value);
$('#units-btn').onclick = () => {
  S.imperial = !S.imperial;
  localStorage.setItem('units', S.imperial ? 'imperial' : 'metric');
  scaleLine?.setUnits(S.imperial ? 'us' : 'metric');
  renderControls();
  renderLegend();
  renderList();
  if (S.selected) showPopup(fromLonLat([S.selected.lon, S.selected.lat]), topPopupHtml(S.selected));
};
$('#about-btn').onclick = () => {
  $('#about-body').innerHTML = aboutHtml(S.index.meta);
  $('#about').showModal();
};

// ------------------------------------------------------------------ custom regions
let overlay = null;
const region = initRegion({
  map, $, S, DATA, tiffFor, hidePopup, showPopup, escapeHtml, linksHtml, landBadges, MANAGERS,
  fmtTime, fmtElev, fmtArea, anchors, tOf, rampAt, rampCss, UNREACH_COLOR, pointLayer, routeLayer,
  go: (path) => (location.hash = `#/${path}`),
  setOverlayLayer: (l) => (overlay = l),
  setSelectedRank: (r) => { S.regionRank = r; pointLayer.changed(); },
  drawRouteCoords: (coords) => {
    routeLayer.getSource().clear();
    pointLayer.getSource().getFeatures().filter((f) => f.get('end')).forEach((f) => pointLayer.getSource().removeFeature(f));
    if (coords.length < 2) return;
    routeLayer.getSource().addFeature(new Feature(new LineString(coords)));
    pointLayer.getSource().addFeature(new Feature({ geometry: new Point(coords[coords.length - 1]), end: true }));
  },
});
function drawing() {
  return !$('#draw-bar').classList.contains('hidden');
}

// ------------------------------------------------------------------ boot
(async function boot() {
  S.index = await getJSON(`${DATA}index.json`);
  const geo = await getJSON(`${DATA}states.geojson`);
  const feats = new GeoJSON().readFeatures(geo, { featureProjection: 'EPSG:3857' });
  const have = new Set(S.index.states.map((s) => s.code));
  stateSource.addFeatures(feats.filter((f) => have.has(f.get('code'))));
  const sel = $('#state-select');
  for (const s of [...S.index.states].sort((a, b) => a.name.localeCompare(b.name))) {
    const o = document.createElement('option');
    o.value = s.code;
    o.textContent = s.name;
    sel.appendChild(o);
  }
  window.addEventListener('hashchange', route);
  await route();
})().catch((e) => {
  console.error(e);
  $('#list').innerHTML = `<li class="muted">Could not load data: ${escapeHtml(e.message)}</li>`;
});
