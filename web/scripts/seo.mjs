// Post-build step: writes crawlable static pages into dist/ so search engines (and link
// previews) see real content. The app itself is a hash-routed SPA, which crawlers index
// as a single page.
//
//   dist/<state-slug>/index.html   one page per state: its most remote spots, in plain HTML
//   dist/states/index.html         all states ranked
//   dist/sitemap.xml  (robots.txt only works at the domain root, so submit this in Search Console)
//
// Usage: node scripts/seo.mjs   (after `vite build`; reads public/data)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DATA = path.join(ROOT, 'public', 'data');
const DIST = path.join(ROOT, 'dist');
const SITE = (process.env.SITE_URL || 'https://thulrus.github.io/UnreachablePlaces/').replace(/\/?$/, '/');
const OG_IMAGE = `${SITE}og.png`;

if (!fs.existsSync(path.join(DATA, 'index.json'))) {
  console.warn('seo: no public/data/index.json, skipping static pages');
  process.exit(0);
}
const index = JSON.parse(fs.readFileSync(path.join(DATA, 'index.json'), 'utf8'));
const today = new Date().toISOString().slice(0, 10);

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const slug = (name) => name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

function fmtTime(min) {
  if (!isFinite(min)) return 'no land route';
  if (min < 60) return `${Math.round(min)} min`;
  if (min >= 48 * 60) return `${(min / 1440).toFixed(1)} days`;
  const h = Math.floor(min / 60), m = Math.round(min % 60);
  return m ? `${h} h ${m} min` : `${h} h`;
}
const fmtDist = (m) => `${(m / 1000).toFixed(1)} km (${(m / 1609.344).toFixed(1)} mi)`;
const fmtElev = (m) => `${Math.round(m).toLocaleString('en-US')} m (${Math.round(m * 3.28084).toLocaleString('en-US')} ft)`;

function where(p) {
  const bits = [];
  if (p.near?.name) bits.push(p.near.km < 1 ? `at ${p.near.name}` : `${p.near.km.toFixed(1)} km ${p.near.bearing} of ${p.near.name}`);
  if (p.land?.units?.length) bits.push(`in ${p.land.units.join(' / ')}`);
  else if (p.land?.unit) bits.push(`in ${p.land.unit}`);
  return bits.join(', ');
}
function landNote(p) {
  if (p.land?.military) return 'Military land, not open to the public.';
  if (p.land?.access === 'XA') return 'Closed to public access.';
  if (p.land?.access === 'RA') return 'Restricted access.';
  return '';
}

function page({ title, description, canonical, body, jsonld }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}" />
<link rel="canonical" href="${canonical}" />
<meta property="og:type" content="article" />
<meta property="og:site_name" content="Unreachable Places" />
<meta property="og:title" content="${esc(title)}" />
<meta property="og:description" content="${esc(description)}" />
<meta property="og:url" content="${canonical}" />
<meta property="og:image" content="${OG_IMAGE}" />
<meta name="twitter:card" content="summary_large_image" />
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><circle cx='16' cy='16' r='14' fill='%23281e3c'/><circle cx='16' cy='16' r='9' fill='%23c2185b'/><circle cx='16' cy='16' r='4' fill='%23ffd54f'/></svg>" />
${jsonld ? `<script type="application/ld+json">${JSON.stringify(jsonld).replace(/</g, '\\u003c')}</script>` : ''}
<style>
:root{--bg:#15121c;--panel:#1d1926;--line:#352e44;--text:#ece8f4;--muted:#a49cb5;--accent:#ff7a45;font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;color:var(--text);background:var(--bg)}
body{margin:0;line-height:1.55}
main{max-width:760px;margin:0 auto;padding:28px 20px 60px}
a{color:var(--accent)}
.brand{font-weight:700;text-decoration:none;color:var(--text);font-size:18px}.brand span{color:var(--accent);margin-left:3px}
h1{font-size:30px;line-height:1.2;margin:26px 0 10px;letter-spacing:-.02em}
h2{font-size:20px;margin:34px 0 8px}
.lead{font-size:17px;color:var(--text)}
.muted,small{color:var(--muted)}
.cta{display:inline-block;background:var(--accent);color:#1a1020;font-weight:700;padding:10px 18px;border-radius:10px;text-decoration:none;margin:10px 0}
ol{padding-left:22px}li{margin:8px 0}
table{border-collapse:collapse;width:100%;font-size:15px}td,th{padding:6px 8px;border-bottom:1px solid var(--line);text-align:left}th{color:var(--muted);font-weight:600}
td.n{text-align:right;white-space:nowrap}
footer{margin-top:40px;color:var(--muted);font-size:14px}
</style>
</head>
<body><main>
<a class="brand" href="${SITE}">Unreachable<span>Places</span></a>
${body}
<footer><a href="${SITE}">Interactive map</a> · <a href="${SITE}states/">All states</a> · <a href="https://github.com/Thulrus/UnreachablePlaces">Source &amp; method</a><br />
Road data © OpenStreetMap contributors. Land status from USGS PAD-US. Land cover from ESA WorldCover.</footer>
</main></body>
</html>
`;
}

function write(rel, html) {
  const out = path.join(DIST, rel);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, html);
}

const urls = [{ loc: SITE, priority: '1.0' }, { loc: `${SITE}states/`, priority: '0.9' }];
const states = [];

for (const st of index.states) {
  const file = path.join(DATA, st.code, 'summary.json');
  if (!fs.existsSync(file)) continue;
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  const hike = s.bands.hike_roads.top || [];
  const dist = s.bands.dist_roads.top || [];
  const top = hike[0];
  if (!top) continue;
  const sl = slug(s.name);
  const url = `${SITE}${sl}/`;
  const app = `${SITE}#/${s.code}`;
  states.push({ name: s.name, code: s.code, slug: sl, top, dist: dist[0] });
  urls.push({ loc: url, priority: '0.8' });

  const title = `The most remote place in ${s.name} — Unreachable Places`;
  const description = `The most remote spot in ${s.name} is ${where(top) || `at ${top.lat.toFixed(3)}, ${top.lon.toFixed(3)}`}: about ${fmtTime(top.value)} of hiking from the nearest road. See the top 10 and an interactive map.`;
  const loc = (p) => `<a href="${app}" title="Open on the map">${p.lat.toFixed(4)}, ${p.lon.toFixed(4)}</a>`;

  const hikeList = hike.map((p) => `<li><b>${fmtTime(p.value)}</b> on foot from the nearest road: ${esc(where(p) || 'no named feature nearby')}${p.town?.name ? `. ${p.town.km.toFixed(0)} km ${p.town.bearing} of ${esc(p.town.name)}` : ''}.
  <br /><small>${loc(p)} · elevation ${fmtElev(p.elevation_m)} · ${esc(p.landcover || '')}${p.all?.dist_roads ? ` · ${fmtDist(p.all.dist_roads)} straight line` : ''}${landNote(p) ? ` · ${landNote(p)}` : ''}</small></li>`).join('\n');
  const distRows = dist.map((p, i) => `<tr><td>${i + 1}</td><td>${esc(where(p))}</td><td class="n">${fmtDist(p.value)}</td></tr>`).join('');

  const body = `
<h1>The most remote place in ${esc(s.name)}</h1>
<p class="lead">The hardest place to reach in ${esc(s.name)} is ${esc(where(top) || 'here')}, at
${loc(top)}. Getting there takes about <b>${fmtTime(top.value)}</b> of hiking from the nearest public road,
accounting for slope, rugged terrain, vegetation, water and trails.${top.town?.name ? ` The nearest town is ${esc(top.town.name)}, ${top.town.km.toFixed(0)} km away.` : ''}</p>
<a class="cta" href="${app}">Explore ${esc(s.name)} on the interactive map →</a>

<h2>Top ${hike.length} hardest-to-reach spots in ${esc(s.name)}</h2>
<p class="muted">Ranked by walking time from the nearest road. The spots are at least ${Math.round(s.separation_km)} km apart.</p>
<ol>${hikeList}</ol>

<h2>Farthest from a road, as the crow flies</h2>
<p class="muted">The classic “pole of inaccessibility”: straight-line distance to the nearest road.</p>
<table><tr><th>#</th><th>Where</th><th>Distance</th></tr>${distRows}</table>

<h2>How it’s measured</h2>
<p>Every ${s.res_m} m square of ${esc(s.name)} gets a walking time from the nearest road using
Tobler’s hiking function, adjusted for ruggedness and land cover. Lakes and large rivers count as barriers
unless a road or trail crosses them. Road data comes from OpenStreetMap, so unmapped private roads can make
some places look more remote than they are. Being remote doesn’t mean you’re allowed to go there:
check land status before you plan a trip.</p>
<p><a href="${SITE}states/">See how ${esc(s.name)} ranks against every other state →</a></p>`;

  write(`${sl}/index.html`, page({
    title, description, canonical: url, body,
    jsonld: {
      '@context': 'https://schema.org',
      '@type': 'Place',
      name: `Most remote place in ${s.name}`,
      description,
      url,
      geo: { '@type': 'GeoCoordinates', latitude: top.lat, longitude: top.lon, elevation: top.elevation_m },
      containedInPlace: { '@type': 'State', name: s.name },
    },
  }));
}

// ranking page
states.sort((a, b) => (b.top.value || 0) - (a.top.value || 0));
const rows = states.map((s, i) => `<tr><td>${i + 1}</td><td><a href="${SITE}${s.slug}/">${esc(s.name)}</a><br /><small>${esc(where(s.top))}</small></td><td class="n">${fmtTime(s.top.value)}</td><td class="n">${s.dist ? fmtDist(s.dist.value) : ''}</td></tr>`).join('\n');
write('states/index.html', page({
  title: 'The most remote place in every US state, ranked — Unreachable Places',
  description: 'All 50 states, DC and Puerto Rico ranked by their most remote spot: hours of hiking from the nearest road, and straight-line distance to a road.',
  canonical: `${SITE}states/`,
  body: `
<h1>The most remote place in every US state</h1>
<p class="lead">Each state’s hardest-to-reach spot, ranked by how long it takes to hike there from the nearest road.
Click a state for its top 10, or <a href="${SITE}">open the interactive map</a>.</p>
<table><tr><th>#</th><th>State</th><th>Hike from road</th><th>Farthest straight-line spot</th></tr>${rows}</table>`,
  jsonld: {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: 'Most remote place in every US state',
    itemListElement: states.map((s, i) => ({ '@type': 'ListItem', position: i + 1, name: s.name, url: `${SITE}${s.slug}/` })),
  },
}));

write('sitemap.xml', `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `  <url><loc>${u.loc}</loc><lastmod>${today}</lastmod><priority>${u.priority}</priority></url>`).join('\n')}
</urlset>
`);

console.log(`seo: wrote ${states.length} state pages, states/, sitemap.xml (${urls.length} urls)`);
