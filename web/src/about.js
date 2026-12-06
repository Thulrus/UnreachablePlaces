export function aboutHtml(meta) {
  const lc = Object.values(meta.landcover)
    .map((c) => `<tr><td>${c.name}</td><td>${c.factor === 0 ? 'impassable' : `${Math.round(c.factor * 100)}%`}</td></tr>`)
    .join('');
  const roads = Object.values(meta.road_classes)
    .filter((r) => r.kmh > 0)
    .map((r) => `${r.name} ${r.kmh}`)
    .join(' · ');
  const gen = meta.generated ? new Date(meta.generated).toLocaleDateString() : '';
  return `
<h2>How this works</h2>
<p>For every ${meta.res_m} m square of every state (500 m in Alaska), we work out how hard it is to get there
from the nearest road. The places that come out on top are the most remote spots in the state.</p>

<h3>Three ways to measure “remote”</h3>
<ul>
  <li><b>Hiking time</b> (the default) is the fastest walk from any road, taking hills, ruggedness and
    ground cover into account. A spot 10 km from a road across a canyon ranks above one 10 km away across flat grassland.</li>
  <li><b>Straight line</b> is the distance as the crow flies to the nearest road. This is the classic
    “pole of inaccessibility.” The top spots are refined against the exact road geometry, so they are accurate to
    a few meters, not just to the ${meta.res_m} m grid.</li>
  <li><b>From a town</b> is the travel time from the nearest town or city: drive on the road network, then hike.</li>
</ul>
<p>You can also choose whether unpaved <b>4x4 / forest / ranch tracks</b> count as roads. If they don’t, they still
count as fast walking routes.</p>

<h3>The walking model</h3>
<p>Walking speed comes from <a href="https://en.wikipedia.org/wiki/Tobler%27s_hiking_function" target="_blank" rel="noopener">Tobler’s hiking function</a>,
<code>v = 6·e<sup>−3.5·|slope + 0.05|</sup></code> km/h. Its top speed is just over 6 km/h on a slight downhill, and it slows sharply on steep
ground. Uphill and downhill are treated differently, because walking <i>to</i> a spot up a ridge takes longer than walking down from it.
On trails and tracks you walk at full Tobler speed. Off-trail, speed is multiplied by a factor for the land cover:</p>
<table><tr><th>Land cover (ESA WorldCover)</th><th>Speed vs. trail</th></tr>${lc}</table>
<p><b>Ruggedness.</b> Slope is measured on a 90 m elevation model, which is finer than the ${meta.res_m} m grid. Each cell
is slowed by how much harder its small-scale terrain is to cross than its average slope suggests. Cliff bands and
badlands that a coarse grid would smooth over still count this way.</p>
<p><b>Water</b> can only be crossed where a road or trail crosses it, such as a bridge or ford. Lakes and large rivers become
barriers, so areas cut off by water can show as <i>no land route</i>. The route search only uses US land. Roads up to
${meta.buffer_m / 1000} km outside a state still count, so places near a state border aren’t made to look falsely remote.</p>
<p><b>Roads you can’t drive to don’t count.</b> Small road networks that aren’t connected to the rest of the
road system, such as the streets of Supai village at the bottom of the Grand Canyon or service roads on Isle Royale,
are treated as walking paths, not starting points. Larger networks on islands served by car ferries still count.</p>
<p>Travel times are calculated with Dijkstra’s algorithm on a grid. Each cell connects to 16 neighbors,
which keeps the error from moving on a grid to about 3%. Driving speeds (km/h) for the “from a town” measure: ${roads}.</p>

<h3>Draw your own region</h3>
<p>Use <b>✏️ Draw a region</b> to outline any area in the US, such as a county, a national forest or a stretch of
desert. Your browser then recomputes hiking times there with the same model, using
terrain, land cover and road data the pipeline exports for each state. You can change what counts as a road
(highways only, all roads, or 4x4 tracks too), whether trails speed you up, your walking pace, and how hard
off-trail travel is. Roads up to 40 km outside the drawn area still count. Regions can be up to 60,000 km²,
and larger ones are computed on a coarser grid. The link includes your region and settings, so you can share it.</p>

<h3>Land status</h3>
<p>Each top spot is checked against <a href="https://www.usgs.gov/programs/gap-analysis-project/science/pad-us-data-overview" target="_blank" rel="noopener">PAD-US 4.1</a>,
the national database of protected and public lands. Spots on military ranges or land closed to the public are flagged,
because being remote doesn’t mean you’re allowed to go there. Spots not found in PAD-US are usually private or state land.</p>

<h3>Limitations</h3>
<ul>
  <li>Road data comes from OpenStreetMap. Missing or unmapped roads (often private ranch and oil-field roads) make places look
    more remote than they are. Roads tagged private or no-access are not counted as roads.</li>
  <li>The model doesn’t include snow, seasons, river fords, vegetation density within a land-cover class, or technical
    climbing. Treat the times as a consistent comparison, not as a hiking plan.</li>
  <li>The model only walks. In lake country like Minnesota’s Boundary Waters, or along barrier islands, a canoe or boat
    can be much faster than the walking times shown.</li>
  <li>Only US roads count. A spot near the Canadian or Mexican border may have a closer road on the
    other side, but you can’t legally start from there without crossing the border.</li>
  <li>Alaska is computed at 500 m, and its outer Aleutian islands west of 180° are left out.</li>
  <li>${meta.res_m} m cells blur narrow features. A route found by clicking on the map follows the coloring downhill and is only
    an approximation. The routes to the top spots are the exact computed paths.</li>
</ul>

<h3>Data</h3>
<ul>
  <li>Roads, trails, towns and place names: © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap contributors</a> (ODbL), via Geofabrik extracts</li>
  <li>Elevation: <a href="https://spacedata.copernicus.eu/collections/copernicus-digital-elevation-model" target="_blank" rel="noopener">Copernicus DEM GLO-90</a> © DLR e.V. 2010–2014 and © Airbus Defence and Space GmbH 2014–2018, provided under COPERNICUS by the European Union and ESA</li>
  <li>Land cover: <a href="https://esa-worldcover.org" target="_blank" rel="noopener">ESA WorldCover 10 m 2021 v200</a> © ESA WorldCover project / Contains modified Copernicus Sentinel data (2021), CC BY 4.0</li>
  <li>Land status: USGS Gap Analysis Project, PAD-US 4.1</li>
  <li>State boundaries: US Census Bureau cartographic boundary files (2023)</li>
</ul>
<p class="muted">Data built ${gen}. Code: <a href="https://github.com/Thulrus/UnreachablePlaces" target="_blank" rel="noopener">github.com/Thulrus/UnreachablePlaces</a>.</p>`;
}
