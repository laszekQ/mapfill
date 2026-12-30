/* OSM access (rate limited + cached) and small geometry helpers. */
'use strict';

const Geo = (() => {
  // simplification in degrees: coarser levels need less detail
  const THRESHOLD = [0.01, 0.003, 0.001, 0.0004];
  let config = {};

  // One request at a time per service, at least `gap` ms apart.
  function limiter(gap) {
    let tail = Promise.resolve(), last = 0;
    return (job) => {
      const run = tail.then(async () => {
        const wait = last + gap - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        try { return await job(); } finally { last = Date.now(); }
      });
      tail = run.catch(() => {});
      return run;
    };
  }
  const overpass = limiter(1100);
  const nominatim = limiter(1100);

  async function getJSON(url, options) {
    const res = await fetch(url, options);
    if (!res.ok) {
      throw new Error(res.status === 429 || res.status === 504
        ? 'The OSM server is busy. Wait a moment and try again.'
        : `OSM request failed (HTTP ${res.status}).`);
    }
    return res.json();
  }

  /* Which administrative areas contain this point? -> [countryId, regionId, districtId, cityId] */
  const chainRequests = new Map();
  function chainAt([lat, lon], cache) {
    const key = lat.toFixed(5) + ',' + lon.toFixed(5);
    if (cache[key]) return Promise.resolve(cache[key]);
    if (chainRequests.has(key)) return chainRequests.get(key);
    const query = `[out:json][timeout:25];is_in(${lat},${lon})->.a;rel(pivot.a)[boundary=administrative];out tags;`;
    const p = overpass(async () => {
      const data = await getJSON(config.overpassUrl, {
        method: 'POST',
        body: new URLSearchParams({ data: query }),
      });
      if (data.remark && !data.elements.length) throw new Error('The OSM server is busy. Try again.');
      return (cache[key] = pickChain(data.elements));
    }).finally(() => chainRequests.delete(key));
    chainRequests.set(key, p);
    return p;
  }

  // OSM admin_level differs between countries, so each scale has fallbacks.
  function pickChain(rels) {
    const first = (...levels) => {
      for (const l of levels) {
        const r = rels.find((e) => e.tags && e.tags.admin_level === String(l));
        if (r) return 'R' + r.id;
      }
      return null;
    };
    const town = () => {
      const r = rels.find((e) => e.tags && /^(city|town)$/.test(e.tags.place || ''));
      return r ? 'R' + r.id : null;
    };
    return [first(2), first(4, 3, 5), first(6, 5), first(8, 7) || town() || first(9)];
  }

  /* Boundary geometry. Requests made in the same tick are batched per scale. */
  const waiting = new Map(); // id -> {level, promise, resolve, reject}
  let scheduled = false;
  function area(id, level) {
    if (waiting.has(id)) return waiting.get(id).promise;
    const entry = { level };
    entry.promise = new Promise((resolve, reject) => Object.assign(entry, { resolve, reject }));
    waiting.set(id, entry);
    if (!scheduled) { scheduled = true; setTimeout(flush, 0); }
    return entry.promise;
  }

  function flush() {
    scheduled = false;
    for (let level = 0; level < THRESHOLD.length; level++) {
      const ids = [...waiting].filter(([, e]) => e.level === level && !e.sent).map(([id]) => id);
      for (let i = 0; i < ids.length; i += 50) lookup(ids.slice(i, i + 50), level);
    }
  }

  function lookup(ids, level) {
    ids.forEach((id) => (waiting.get(id).sent = true));
    const settle = (id, fn, value) => {
      const e = waiting.get(id);
      waiting.delete(id);
      e[fn](value);
    };
    nominatim(() => {
      const url = new URL(config.geocoderUrl.replace(/\/$/, '') + '/lookup');
      url.search = new URLSearchParams({
        osm_ids: ids.join(','),
        format: 'jsonv2',
        polygon_geojson: '1',
        polygon_threshold: String(THRESHOLD[level]),
      });
      return getJSON(url);
    }).then((results) => {
      for (const id of ids) {
        const hit = results.find((r) => 'R' + r.osm_id === id);
        if (hit && /Polygon$/.test(hit.geojson?.type)) {
          settle(id, 'resolve', { name: hit.name || hit.display_name, geometry: hit.geojson });
        } else {
          settle(id, 'reject', Object.assign(new Error('OSM has no boundary shape for this area.'), { permanent: true }));
        }
      }
    }).catch((err) => ids.forEach((id) => settle(id, 'reject', err)));
  }

  /* ---- geometry (GeoJSON order: [lon, lat]) ---- */
  const polygonsOf = (g) => (g.type === 'Polygon' ? [g.coordinates] : g.coordinates);

  function inRing(x, y, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  function contains(geometry, [lat, lon]) {
    return polygonsOf(geometry).some(
      ([outer, ...holes]) => inRing(lon, lat, outer) && !holes.some((h) => inRing(lon, lat, h)));
  }

  // A point that is really inside the ring (the centroid may not be, for concave shapes).
  function interiorPoint(ring) {
    const lats = ring.map((p) => p[1]);
    const min = Math.min(...lats), max = Math.max(...lats);
    for (const f of [0.5, 0.37, 0.63, 0.21, 0.79]) {
      const y = min + (max - min) * f;
      const xs = [];
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i], [xj, yj] = ring[j];
        if (yi > y !== yj > y) xs.push(((xj - xi) * (y - yi)) / (yj - yi) + xi);
      }
      xs.sort((a, b) => a - b);
      let best = null;
      for (let i = 0; i + 1 < xs.length; i += 2) {
        if (!best || xs[i + 1] - xs[i] > best[1] - best[0]) best = [xs[i], xs[i + 1]];
      }
      if (best) return [y, (best[0] + best[1]) / 2];
    }
    return [ring[0][1], ring[0][0]];
  }

  // Points used to decide which regions a custom area touches: its middle plus
  // up to 4 spots just inside the corners. At most 5 lookups per area.
  function samplePoints(ring) {
    const mid = interiorPoint(ring);
    const points = [mid];
    const step = Math.max(1, Math.ceil(ring.length / 4));
    for (let i = 0; i < ring.length && points.length < 5; i += step) {
      const p = [ring[i][1] * 0.9 + mid[0] * 0.1, ring[i][0] * 0.9 + mid[1] * 0.1];
      if (inRing(p[1], p[0], ring)) points.push(p);
    }
    return points;
  }

  return {
    configure: (c) => (config = c),
    chainAt, area, contains, polygonsOf, samplePoints, pickChain,
  };
})();
