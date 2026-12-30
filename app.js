'use strict';

const LEVELS = ['Countries', 'Regions', 'Districts', 'Cities', 'Custom areas'];
const ONE = ['country', 'region', 'district', 'city', 'custom area'];
const CUSTOM = 4;
const PALETTE = ['#e4572e', '#f3a712', '#f7e03c', '#76b041', '#17a398',
                 '#2e86de', '#4c51bf', '#9b5de5', '#e05299', '#6b7280'];
const FILL_ALPHA = 0.7; // keep in sync with .leaflet-fills-pane
const $ = (id) => document.getElementById(id);

/* ---------- state ----------
   fills: "level:areaId" -> {level, id, color, point, t}   (only what the user painted)
   customs: id -> {name, geometry}
   areas: id -> {name, geometry}   chains: "lat,lon" -> [ids]   (download caches)   */
let data = { fills: {}, customs: {} };
const areas = {};
const chains = {};
const failed = new Map(); // request key -> may retry? (also marks requests in progress)
const history = [];
const ui = { tool: 'hand', level: 1, color: PALETTE[0], erase: false };
let drawList = [];
let busy = 0;
let configReady = false;

/* ---------- map ---------- */
const map = L.map('map', { zoomControl: false, minZoom: 2, worldCopyJump: false,
  maxBounds: [[-85, -200], [85, 200]] }).setView([52, 19], 5);
L.control.zoom({ position: 'bottomright' }).addTo(map);
map.createPane('fills').style.zIndex = 350;
map.createPane('draft').style.zIndex = 450;
const fillLayer = L.layerGroup().addTo(map);
const draftLayer = L.layerGroup().addTo(map);
const fillRenderer = L.svg({ pane: 'fills', padding: 0.5 });
const draftRenderer = L.svg({ pane: 'draft', padding: 0.5 });

/* ---------- messages ---------- */
let toastTimer;
function toast(text, ms = 4000) {
  clearTimeout(toastTimer);
  $('status').textContent = text;
  $('status').hidden = !text;
  if (text && ms) toastTimer = setTimeout(() => toast(busy ? 'Loading boundaries…' : '', 0), ms);
}
async function working(promise) {
  busy++;
  toast('Loading boundaries…', 0);
  try { return await promise; }
  finally { if (!--busy && $('status').textContent === 'Loading boundaries…') toast(''); }
}

function ready() {
  if (configReady) return true;
  $('setup').hidden = false;
  return false;
}

/* ---------- what is visible at the current scale ---------- */
const geometryOf = (fill) =>
  fill.level === CUSTOM ? data.customs[fill.id]?.geometry : areas[fill.id]?.geometry;
const nameOf = (fill) =>
  fill.level === CUSTOM ? data.customs[fill.id]?.name : areas[fill.id]?.name;

function pointsOf(fill) {
  return fill.level === CUSTOM
    ? Geo.samplePoints(data.customs[fill.id].geometry.coordinates[0])
    : [fill.point];
}

// Fetch something needed only for display, then redraw.
function background(key, start) {
  if (!configReady || failed.has(key)) return;
  failed.set(key, false);
  working(start()).then(() => { failed.delete(key); persist(); render(); })
    .catch((err) => { failed.set(key, !err.permanent); toast(err.message); });
}

function buildDrawList() {
  const S = ui.level;
  const fills = Object.entries(data.fills).sort((a, b) => a[1].level - b[1].level || a[1].t - b[1].t);
  const inherited = [], direct = [], loose = [], parents = new Map();

  for (const [key, f] of fills) {
    const geometry = geometryOf(f);
    if (!geometry) {
      if (f.level !== CUSTOM) {
        background('a' + f.id, async () => (areas[f.id] = await Geo.area(f.id, f.level)));
      }
      continue;
    }
    const own = { geometry, color: f.color, name: nameOf(f), level: f.level, keys: [key] };
    if (f.level < S) inherited.push({ ...own, kind: 'inherited' });
    else if (f.level === S) direct.push({ ...own, kind: 'direct' });
    else {
      // Finer than the view: paint the parent(s) at this scale, without storing anything.
      let fallback = false;
      for (const point of pointsOf(f)) {
        const chain = chains[point[0].toFixed(5) + ',' + point[1].toFixed(5)];
        if (!chain) {
          fallback = true;
          background('c' + point, () => Geo.chainAt(point, chains));
          continue;
        }
        const id = chain[S];
        if (!id) { fallback = true; continue; }
        if (!areas[id]) {
          fallback = true;
          background('a' + id, async () => (areas[id] = await Geo.area(id, S)));
          continue;
        }
        if (!parents.has(id)) parents.set(id, new Map());
        parents.get(id).set(key, f);
      }
      if (fallback) loose.push({ ...own, kind: 'loose' });
    }
  }

  const derived = [];
  for (const [id, children] of parents) {
    if (data.fills[S + ':' + id]) continue; // painted directly: that wins
    const score = new Map(); // color -> [count, newest]
    for (const f of children.values()) {
      const s = score.get(f.color) || [0, 0];
      score.set(f.color, [s[0] + 1, Math.max(s[1], f.t)]);
    }
    const color = [...score].sort((a, b) => b[1][0] - a[1][0] || b[1][1] - a[1][1])[0][0];
    derived.push({ geometry: areas[id].geometry, color, name: areas[id].name, level: S,
      kind: 'derived', keys: [...children.keys()] });
  }
  // bottom -> top
  return [...inherited, ...derived, ...loose, ...direct];
}

const toLatLngs = (geometry) => Geo.polygonsOf(geometry).map(
  (poly) => poly.map((ring) => ring.map(([x, y]) => [y, x])));

function render() {
  drawList = buildDrawList();
  fillLayer.clearLayers();
  for (const item of drawList) {
    L.polygon(toLatLngs(item.geometry), { renderer: fillRenderer, interactive: false,
      color: '#fff', weight: 1, fillColor: item.color, fillOpacity: 1 }).addTo(fillLayer);
  }
  if (ui.level === CUSTOM) {
    for (const c of Object.values(data.customs)) {
      L.polygon(toLatLngs(c.geometry), { renderer: draftRenderer, interactive: false,
        color: '#222', weight: 1.5, dashArray: '5 4', fill: false }).addTo(fillLayer);
    }
  }
  const counts = [0, 0, 0, 0, 0];
  Object.values(data.fills).forEach((f) => counts[f.level]++);
  document.querySelectorAll('#levels button').forEach((b, i) => {
    b.classList.toggle('on', i === ui.level);
    b.querySelector('small').textContent = counts[i] || '';
  });
  $('undo').disabled = !history.length;
}

/* ---------- editing ---------- */
function commit(change) {
  history.push(JSON.stringify(data));
  if (history.length > 100) history.shift();
  change();
  persist();
  render();
}
function undo() {
  if (!history.length) return;
  data = JSON.parse(history.pop());
  persist();
  render();
}

const newFill = (level, id, color, point) => ({ level, id, color, point, t: Date.now() });
const customAt = (point) => Object.keys(data.customs).reverse()
  .find((id) => Geo.contains(data.customs[id].geometry, point));
const topItemAt = (point) => [...drawList].reverse().find((i) => Geo.contains(i.geometry, point));

async function fillAt(point) {
  const level = ui.level, color = ui.color;
  if (level === CUSTOM) {
    const id = customAt(point);
    if (!id) return toast('No custom area here. Draw one with the Area tool first.');
    return commit(() => (data.fills[CUSTOM + ':' + id] = newFill(CUSTOM, id, color)));
  }
  // Already painted at this scale: recolor without asking OSM.
  const known = drawList.find((i) => i.kind === 'direct' && Geo.contains(i.geometry, point));
  if (known) {
    const f = data.fills[known.keys[0]];
    if (f.color !== color) commit(() => Object.assign(data.fills[known.keys[0]], { color, t: Date.now() }));
    return;
  }
  if (!ready()) return;
  try {
    const id = (await working(Geo.chainAt(point, chains)))[level];
    if (!id) return toast(`OSM has no ${ONE[level]} boundary here.`);
    areas[id] = areas[id] || await working(Geo.area(id, level));
    commit(() => (data.fills[level + ':' + id] = newFill(level, id, color, point)));
    toast(areas[id].name, 2000);
  } catch (err) {
    toast(err.message);
  }
}

function eraseAt(point) {
  const item = topItemAt(point);
  if (item && item.kind === 'direct') {
    return commit(() => delete data.fills[item.keys[0]]);
  }
  if (item && item.kind === 'inherited') {
    return toast(`This color was painted at the ${LEVELS[item.level]} scale. Switch to it to erase.`);
  }
  if (item) {
    const what = item.keys.length === 1 ? '1 smaller fill' : `${item.keys.length} smaller fills`;
    if (confirm(`${item.name} looks filled because of ${what} inside it. Erase ${what}?`)) {
      commit(() => item.keys.forEach((k) => delete data.fills[k]));
    }
    return;
  }
  const id = ui.level === CUSTOM && customAt(point);
  if (id && confirm(`Delete ${data.customs[id].name}?`)) commit(() => delete data.customs[id]);
}

/* ---------- custom polygon tool ---------- */
let draft = [];
function drawDraft(cursor) {
  draftLayer.clearLayers();
  $('draw-done').disabled = draft.length < 3;
  $('draw-undo').disabled = !draft.length;
  if (!draft.length) return;
  L.polyline(cursor ? [...draft, cursor] : draft,
    { renderer: draftRenderer, color: ui.color, weight: 2, interactive: false }).addTo(draftLayer);
  draft.forEach((p, i) => L.circleMarker(p, { renderer: draftRenderer, radius: i ? 4 : 6,
    color: '#222', weight: 1.5, fillColor: '#fff', fillOpacity: 1, interactive: false }).addTo(draftLayer));
}
const near = (a, b, px) => map.latLngToContainerPoint(a).distanceTo(map.latLngToContainerPoint(b)) < px;

function addVertex(latlng) {
  if (draft.length >= 3 && near(latlng, draft[0], 12)) return finishDraft();
  if (draft.length && near(latlng, draft[draft.length - 1], 6)) return; // double click
  draft.push(latlng);
  drawDraft();
}
function finishDraft() {
  if (draft.length < 3) return;
  const ring = draft.map((p) => [p.lng, p.lat]);
  ring.push(ring[0]);
  const id = 'C' + Date.now().toString(36);
  const n = Math.max(0, ...Object.values(data.customs).map((c) => +c.name.split(' ').pop() || 0)) + 1;
  draft = [];
  drawDraft();
  ui.level = CUSTOM;
  commit(() => {
    data.customs[id] = { name: 'Area ' + n, geometry: { type: 'Polygon', coordinates: [ring] } };
    data.fills[CUSTOM + ':' + id] = newFill(CUSTOM, id, ui.color);
  });
}

/* ---------- tools and input ---------- */
function setTool(tool) {
  ui.tool = tool;
  if (tool !== 'polygon') draft = [];
  drawDraft();
  $('draw-bar').hidden = tool !== 'polygon';
  $('map').classList.remove('tool-hand', 'tool-bucket', 'tool-polygon');
  $('map').classList.add('tool-' + tool);
  map.doubleClickZoom[tool === 'hand' ? 'enable' : 'disable']();
  document.querySelectorAll('[data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === tool));
}
function setColor(color) {
  ui.color = color;
  $('color').value = color;
  setErase(false);
  document.querySelectorAll('#swatches button').forEach((b) => b.classList.toggle('on', b.dataset.color === color));
  drawDraft();
}
function setErase(on) {
  ui.erase = on;
  $('erase').classList.toggle('on', on);
  if (on) setTool('bucket');
}

map.on('click', (e) => {
  if (!$('crop').hidden) return;
  const point = [e.latlng.lat, e.latlng.lng];
  if (ui.tool === 'polygon') addVertex(e.latlng);
  else if (ui.tool === 'bucket') ui.erase ? eraseAt(point) : fillAt(point);
  else {
    const item = topItemAt(point);
    if (!item) return;
    const label = document.createElement('div');
    label.textContent = item.name + (item.kind === 'derived' ? ' (has fills inside)' : '');
    L.popup({ closeButton: false }).setLatLng(e.latlng).setContent(label).openOn(map);
  }
});
map.on('contextmenu', (e) => {
  if (ui.tool === 'bucket' && $('crop').hidden) eraseAt([e.latlng.lat, e.latlng.lng]);
});
map.on('mousemove', (e) => { if (ui.tool === 'polygon' && draft.length) drawDraft(e.latlng); });

document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, select') || !$('crop').hidden) {
    if (e.key === 'Escape') closeExport();
    return;
  }
  const k = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); return undo(); }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (k === 'h') setTool('hand');
  else if (k === 'b') { setErase(false); setTool('bucket'); }
  else if (k === 'p') setTool('polygon');
  else if (k === 'e') setErase(!ui.erase);
  else if (ui.tool === 'polygon') {
    if (k === 'enter') { e.preventDefault(); finishDraft(); }
    else if (k === 'escape') { draft = []; drawDraft(); }
    else if (k === 'backspace') { draft.pop(); drawDraft(); }
  }
});

/* ---------- panel ---------- */
LEVELS.forEach((label, i) => {
  const b = document.createElement('button');
  b.append(label, document.createElement('small'));
  b.onclick = () => {
    ui.level = i;
    failed.forEach((retry, key) => retry && failed.delete(key)); // busy server: try again
    render();
  };
  $('levels').append(b);
});
PALETTE.forEach((color) => {
  const b = document.createElement('button');
  b.dataset.color = color;
  b.style.background = color;
  b.title = color;
  b.onclick = () => { setColor(color); if (ui.tool === 'hand') setTool('bucket'); };
  $('swatches').append(b);
});
document.querySelectorAll('[data-tool]').forEach((b) => (b.onclick = () => {
  if (b.dataset.tool === 'bucket') setErase(false);
  setTool(b.dataset.tool);
}));
$('color').oninput = (e) => setColor(e.target.value);
$('erase').onclick = () => setErase(!ui.erase);
$('undo').onclick = undo;
$('clear').onclick = () => {
  if (confirm('Remove all fills and custom areas?')) commit(() => (data = { fills: {}, customs: {} }));
};
$('draw-done').onclick = finishDraft;
$('draw-cancel').onclick = () => { draft = []; drawDraft(); setTool('hand'); };
$('draw-undo').onclick = () => { draft.pop(); drawDraft(); };

/* ---------- storage ---------- */
const db = new Promise((resolve, reject) => {
  const req = indexedDB.open('mapfill', 1);
  req.onupgradeneeded = () => req.result.createObjectStore('kv');
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});
const snapshot = () => ({ version: 1, data, areas, chains });
let saveTimer;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      (await db).transaction('kv', 'readwrite').objectStore('kv').put(snapshot(), 'project');
    } catch { toast('Could not save in this browser. Use Save to keep your work.'); }
  }, 300);
}
async function restore() {
  try {
    const store = (await db).transaction('kv').objectStore('kv');
    const saved = await new Promise((res, rej) => {
      const r = store.get('project');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    if (saved) apply(saved);
  } catch { /* private mode: start empty */ }
}
function apply(project) {
  if (project?.version !== 1 || !project.data?.fills || !project.data?.customs) {
    throw new Error('This is not a MapFill project file.');
  }
  data = project.data;
  Object.assign(areas, project.areas);
  Object.assign(chains, project.chains);
}
function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
$('save').onclick = () =>
  download(new Blob([JSON.stringify(snapshot())], { type: 'application/json' }), 'mapfill-project.json');
$('load').onclick = () => $('file').click();
$('file').onchange = async () => {
  const file = $('file').files[0];
  $('file').value = '';
  if (!file) return;
  try {
    const project = JSON.parse(await file.text());
    history.push(JSON.stringify(data));
    apply(project);
    failed.clear();
    persist();
    render();
    const all = drawList.flatMap((i) => toLatLngs(i.geometry).flat(2));
    if (all.length) map.fitBounds(all);
  } catch (err) {
    toast(err.message);
  }
};

/* ---------- export ---------- */
let crop;
const MIN_W = 240, MIN_H = 120;
function placeCrop() {
  Object.assign($('crop-box').style, { left: crop.x + 'px', top: crop.y + 'px',
    width: crop.w + 'px', height: crop.h + 'px' });
}
function openExport() {
  setTool('hand');
  map.closePopup();
  const { x: W, y: H } = map.getSize();
  crop = { x: W * 0.1, y: H * 0.12, w: W * 0.8, h: H * 0.68 };
  // start around the painted areas if they are on screen
  const pts = drawList.flatMap((i) => toLatLngs(i.geometry).flat(2))
    .map((p) => map.latLngToContainerPoint(p));
  if (pts.length) {
    const b = pts.reduce((acc, p) => acc.extend(p), L.bounds(pts[0], pts[0]));
    const x = Math.max(12, b.min.x - 20), y = Math.max(12, b.min.y - 20);
    const w = Math.min(W - 12, b.max.x + 20) - x, h = Math.min(H - 90, b.max.y + 20) - y;
    if (w >= MIN_W && h >= MIN_H) crop = { x, y, w, h };
  }
  placeCrop();
  $('crop').hidden = $('export-bar').hidden = false;
  document.body.classList.add('exporting');
}
function closeExport() {
  $('crop').hidden = $('export-bar').hidden = true;
  document.body.classList.remove('exporting');
}

$('crop-box').addEventListener('pointerdown', (e) => {
  e.preventDefault();
  const handle = e.target.dataset.h || '';
  const start = { px: e.clientX, py: e.clientY, ...crop };
  const move = (ev) => {
    const dx = ev.clientX - start.px, dy = ev.clientY - start.py;
    const { x: W, y: H } = map.getSize();
    const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
    if (!handle) {
      crop.x = clamp(start.x + dx, 0, W - start.w);
      crop.y = clamp(start.y + dy, 0, H - start.h);
    } else {
      let l = start.x, t = start.y, r = start.x + start.w, b = start.y + start.h;
      if (handle.includes('w')) l = clamp(l + dx, 0, r - MIN_W);
      if (handle.includes('e')) r = clamp(r + dx, l + MIN_W, W);
      if (handle.includes('n')) t = clamp(t + dy, 0, b - MIN_H);
      if (handle.includes('s')) b = clamp(b + dy, t + MIN_H, H);
      crop = { x: l, y: t, w: r - l, h: b - t };
    }
    placeCrop();
  };
  const up = () => {
    removeEventListener('pointermove', move);
    removeEventListener('pointerup', up);
    removeEventListener('pointercancel', up);
  };
  addEventListener('pointermove', move);
  addEventListener('pointerup', up);
  addEventListener('pointercancel', up);
});

function renderPNG() {
  const k = +$('x-scale').value;
  const base = $('x-base').checked;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(crop.w * k);
  canvas.height = Math.round(crop.h * k);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (base || !$('x-clear').checked) {
    ctx.fillStyle = base ? '#eef0f2' : '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }

  if (base) {
    // Reuse the tiles already on screen: no extra downloads from the tile server.
    const origin = $('map').getBoundingClientRect();
    ctx.globalAlpha = 0.75;
    for (const img of document.querySelectorAll('.leaflet-tile-pane img.leaflet-tile-loaded')) {
      const r = img.getBoundingClientRect();
      ctx.drawImage(img, (r.left - origin.left - crop.x) * k, (r.top - origin.top - crop.y) * k,
        r.width * k, r.height * k);
    }
    ctx.globalAlpha = 1;
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const d = pixels.data;
    for (let i = 0; i < d.length; i += 4) {
      d[i] = d[i + 1] = d[i + 2] = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
    }
    ctx.putImageData(pixels, 0, 0);
  }

  // Shapes go on their own layer so overlapping fills don't mix colors.
  const layer = document.createElement('canvas');
  layer.width = canvas.width;
  layer.height = canvas.height;
  const l = layer.getContext('2d');
  l.lineWidth = k;
  l.lineJoin = 'round';
  l.strokeStyle = '#fff';
  for (const item of drawList) {
    l.fillStyle = item.color;
    for (const poly of toLatLngs(item.geometry)) {
      l.beginPath();
      for (const ring of poly) {
        ring.forEach((ll, i) => {
          const p = map.latLngToContainerPoint(ll);
          l[i ? 'lineTo' : 'moveTo']((p.x - crop.x) * k, (p.y - crop.y) * k);
        });
        l.closePath();
      }
      l.fill('evenodd');
      l.stroke();
    }
  }
  ctx.globalAlpha = FILL_ALPHA;
  ctx.drawImage(layer, 0, 0);
  ctx.globalAlpha = 1;

  // Required by the OpenStreetMap licence.
  const text = '© OpenStreetMap contributors';
  ctx.font = `${11 * k}px system-ui, sans-serif`;
  const tw = ctx.measureText(text).width;
  ctx.fillStyle = 'rgba(255,255,255,.85)';
  ctx.fillRect(canvas.width - tw - 8 * k, canvas.height - 16 * k, tw + 8 * k, 16 * k);
  ctx.fillStyle = '#333';
  ctx.fillText(text, canvas.width - tw - 4 * k, canvas.height - 4 * k);
  return canvas;
}

$('export').onclick = openExport;
$('x-cancel').onclick = closeExport;
$('x-go').onclick = () => {
  if (busy) return toast('Still loading boundaries. Try again in a moment.');
  try {
    renderPNG().toBlob((blob) => {
      if (!blob) return toast('The image is too large. Pick a smaller size.');
      download(blob, 'map.png');
      closeExport();
    }, 'image/png');
  } catch {
    toast('The base map tiles block export. Untick "Base map" and try again.');
  }
};
map.on('resize', () => { if (!$('crop').hidden) openExport(); });

/* ---------- start ---------- */
(async () => {
  setTool('hand');
  setColor(ui.color);
  let config = {};
  try {
    config = await (await fetch('config.json', { cache: 'no-store' })).json();
  } catch { /* opened as a file, or config missing */ }
  Geo.configure(config);
  configReady = Boolean(config.geocoderUrl && config.overpassUrl);
  if (config.tileUrl) {
    L.tileLayer(config.tileUrl, { maxZoom: 19, crossOrigin: 'anonymous',
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' }).addTo(map);
  }
  if (!configReady) {
    // static text only
    $('setup').innerHTML = location.protocol === 'file:'
      ? '<b>Serve this folder over HTTP.</b> Run <code>python3 -m http.server</code> here and open http://localhost:8000.'
      : '<b>Boundary lookup is off.</b> Read the <a target="_blank" rel="noopener" href="https://operations.osmfoundation.org/policies/nominatim/">Nominatim usage policy</a>, then set <code>geocoderUrl</code> in <code>config.json</code> (see README). Custom areas work without it.';
    $('setup').hidden = false;
  }
  await restore();
  render();
})();
