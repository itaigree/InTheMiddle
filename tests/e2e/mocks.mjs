// Network mocks for end-to-end tests: OpenStreetMap services (Photon, OSRM,
// Overpass, tiles) and a fake Google Maps JavaScript API.

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const PLACES = {
  חיפה: { name: 'חיפה', lat: 32.794, lng: 34.9896, state: 'מחוז חיפה' },
  'תל אביב': { name: 'תל אביב-יפו', lat: 32.0853, lng: 34.7818, state: 'מחוז תל אביב' },
  'באר שבע': { name: 'באר שבע', lat: 31.2518, lng: 34.7913, state: 'מחוז הדרום' },
  ירושלים: { name: 'ירושלים', lat: 31.7784, lng: 35.2066, state: 'מחוז ירושלים' },
};

function haversine(a, b) {
  const R = 6371008.8;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

const SPEED = 20; // m/s

function lookup(q) {
  const key = Object.keys(PLACES).find((k) => q.includes(k) || k.includes(q));
  return key ? PLACES[key] : null;
}

const json = (body, status = 200) => ({
  status,
  contentType: 'application/json',
  headers: { 'access-control-allow-origin': '*' },
  body: JSON.stringify(body),
});

/** Points along the straight line a→b. */
function line(a, b, n = 20) {
  return Array.from({ length: n + 1 }, (_, i) => ({ lat: a.lat + ((b.lat - a.lat) * i) / n, lng: a.lng + ((b.lng - a.lng) * i) / n }));
}

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

/**
 * What Photon answers for ירושלים, as the real one does: the city twice (the place and
 * its boundary, which read the same) and the street ירושלים in other towns, one of
 * them in two pieces.
 */
function jerusalemFeatures(city) {
  const feature = (lng, lat, properties) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [lng, lat] }, properties });
  const street = (lng, lat, district, town, state) =>
    feature(lng, lat, { osm_key: 'highway', osm_value: 'tertiary', type: 'street', name: 'ירושלים', district, city: town, state });
  return [
    feature(city.lng, city.lat, { osm_key: 'place', osm_value: 'city', type: 'city', name: city.name, state: city.state }),
    feature(city.lng + 0.01, city.lat + 0.01, { osm_key: 'place', osm_value: 'city', type: 'other', name: city.name, city: city.name, state: city.state }),
    street(34.83, 31.9595, 'נרקיסים', 'ראשון לציון', 'מחוז המרכז'),
    street(34.8326, 31.9594, 'נרקיסים', 'ראשון לציון', 'מחוז המרכז'),
    street(34.7486, 32.026, 'בת ים', 'בת ים', 'מחוז תל אביב'),
  ];
}

/**
 * Install OSM mocks on a Playwright page/context. Returns a log of requests per service.
 * `failOverpass: true` makes every Overpass mirror answer 504; `failPhotonPlaces: true`
 * makes Photon's nearest-places lookup answer 503 (a tag, e.g. 'amenity:cafe': only the
 * request for it); `failPhoton: true` makes Photon's
 * search (autocomplete and lookups) answer 503, and Nominatim then finds the places;
 * `failNominatim: true` makes Nominatim answer 503; `failTransit: true` makes
 * Transitous answer 500; `noTransitService: true` returns no connections;
 * `emptyWithin: meters` makes Overpass find nothing in searches up to that radius.
 */
export async function mockOsm(
  target,
  {
    failOverpass = false,
    failPhotonPlaces = false,
    failPhoton = false,
    failNominatim = false,
    failTransit = false,
    noTransitService = false,
    emptyWithin = 0,
  } = {},
) {
  const log = { photon: [], photonPlaces: [], nominatim: [], osrmRoute: [], osrmTable: [], overpass: [], transit: [] };
  // OSM ids per tag, so places of different kinds never share an id (as in OSM).
  const tagIds = new Map();
  const idBase = (tag) => {
    if (!tagIds.has(tag)) tagIds.set(tag, 5000 + 100 * tagIds.size);
    return tagIds.get(tag);
  };

  await target.route('https://photon.komoot.io/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith('/reverse')) {
      // Nearest places of the asked OSM tags around lat/lon.
      const tags = url.searchParams.getAll('osm_tag');
      log.photonPlaces.push(tags.join(','));
      if (failPhotonPlaces === true || tags.includes(failPhotonPlaces)) {
        route.fulfill(json({ message: 'unavailable' }, 503));
        return;
      }
      const lat = Number(url.searchParams.get('lat'));
      const lng = Number(url.searchParams.get('lon'));
      const features = tags.slice(0, 1).flatMap((tag, t) => {
        const [key, value] = tag.split(':');
        return [0, 1, 2].map((k) => ({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [lng + (k - 1) * 0.003, lat + t * 0.002 + 0.001] },
          properties: { osm_type: 'N', osm_id: idBase(tag) + k, osm_key: key, osm_value: value, name: `${value} ${k + 1}` },
        }));
      });
      route.fulfill(json({ type: 'FeatureCollection', features }));
      return;
    }
    const q = url.searchParams.get('q') || '';
    log.photon.push(q);
    if (failPhoton) {
      route.fulfill(json({ message: 'unavailable' }, 503));
      return;
    }
    if (url.searchParams.get('lang') !== 'default') {
      route.fulfill(json({ message: 'test mock: expected lang=default' }, 400));
      return;
    }
    const hit = lookup(q);
    const features = !hit
      ? []
      : hit === PLACES['ירושלים']
        ? jerusalemFeatures(hit)
        : [
            {
              type: 'Feature',
              geometry: { type: 'Point', coordinates: [hit.lng, hit.lat] },
              properties: { name: hit.name, state: hit.state, country: 'ישראל', osm_key: 'place', osm_value: 'city' },
            },
          ];
    const limit = Number(url.searchParams.get('limit')) || features.length;
    route.fulfill(json({ type: 'FeatureCollection', features: features.slice(0, limit) }));
  });

  // Nominatim: free-text lookups only (the app asks it while Photon is down).
  await target.route('https://nominatim.openstreetmap.org/**', (route) => {
    const url = new URL(route.request().url());
    const q = url.searchParams.get('q') || '';
    log.nominatim.push(q);
    if (failNominatim) {
      route.fulfill(json({ message: 'unavailable' }, 503));
      return;
    }
    const hit = lookup(q);
    route.fulfill(json(hit ? [{ lat: String(hit.lat), lon: String(hit.lng), name: hit.name, display_name: `${hit.name}, ישראל` }] : []));
  });

  // No road joins Cyprus to the rest.
  const abroad = (p) => p.lat > 34.3 && p.lng < 34.2;
  const osrm = (route) => {
    const url = new URL(route.request().url());
    const coords = url.pathname
      .split('/')
      .pop()
      .split(';')
      .map((c) => {
        const [lng, lat] = c.split(',').map(Number);
        return { lat, lng };
      });
    if (url.pathname.includes('/route/')) {
      log.osrmRoute.push(url.pathname + url.search);
      if (new Set(coords.map(abroad)).size > 1) {
        route.fulfill(json({ code: 'NoRoute', message: 'Impossible route between points' }, 400));
        return;
      }
      // Straight lines through every point (the start, any via points, the end).
      const pts = coords.slice(1).flatMap((c, i) => line(coords[i], c).slice(i ? 1 : 0));
      const durations = pts.slice(1).map((p, i) => haversine(pts[i], p) / SPEED);
      const distance = durations.reduce((sum, d) => sum + d, 0) * SPEED;
      route.fulfill(
        json({
          code: 'Ok',
          routes: [
            {
              distance,
              duration: distance / SPEED,
              geometry: { type: 'LineString', coordinates: pts.map((p) => [p.lng, p.lat]) },
              legs: [{ annotation: { duration: durations } }],
            },
          ],
        }),
      );
      return;
    }
    log.osrmTable.push(url.pathname);
    const sources = url.searchParams.get('sources').split(';').map(Number);
    const destinations = url.searchParams.get('destinations').split(';').map(Number);
    route.fulfill(
      json({
        code: 'Ok',
        durations: sources.map((s) => destinations.map((d) => (abroad(coords[s]) === abroad(coords[d]) ? haversine(coords[s], coords[d]) / SPEED : null))),
        // Every point is on a road.
        destinations: destinations.map((d) => ({ location: [coords[d].lng, coords[d].lat], distance: 0, name: '' })),
      }),
    );
  };
  await target.route('https://router.project-osrm.org/**', osrm);
  await target.route('https://routing.openstreetmap.de/**', osrm);

  const overpass = (route) => {
    const body = new URLSearchParams(route.request().postData() || '').get('data') || '';
    log.overpass.push(body);
    if (failOverpass) {
      route.fulfill({ status: 504, body: 'Gateway Timeout', headers: { 'access-control-allow-origin': '*' } });
      return;
    }
    const m = body.match(/around:(\d+),([\d.]+),([\d.]+)/);
    const center = { lat: Number(m[2]), lng: Number(m[3]) };
    const elements = [];
    const radius = Math.max(...[...body.matchAll(/around:(\d+)/g)].map((r) => Number(r[1])));
    if (radius <= emptyWithin) {
      route.fulfill(json({ version: 0.6, elements }));
      return;
    }
    const add = (tags, k) => {
      const i = elements.length;
      elements.push({
        type: 'node',
        id: 1000 + i,
        lat: center.lat + ((k % 3) - 1) * 0.004,
        lon: center.lng + (Math.floor(k / 3) - 1) * 0.004,
        tags,
      });
    };
    for (let k = 0; k < 5; k++) {
      // Cafes 1–2 close for Shabbat, cafe 3 is open on Saturday, cafes 4–5 have no hours.
      const hours = ['Su-Th 07:00-23:00; Fr 07:00-14:00; Sa off', 'Su-Th 08:00-22:00; Fr 08:00-15:00', 'Mo-Su 08:00-23:00'][k];
      if (body.includes('"amenity"~"^(cafe|ice_cream)$"')) add({ amenity: 'cafe', name: `קפה ${k + 1}`, ...(hours && { opening_hours: hours }) }, k);
      if (body.includes('"shop"="mall"') && k < 2) add({ shop: 'mall', name: `קניון ${k + 1}`, website: 'x' }, k + 3);
      if (body.includes('"leisure"="park"')) add({ leisure: 'park', name: `פארק ${k + 1}` }, k + 1);
      if (body.includes('"tourism"="viewpoint"') && k < 3) add({ tourism: 'viewpoint', name: `תצפית ${k + 1}` }, k + 2);
    }
    route.fulfill(json({ version: 0.6, elements }));
  };
  await target.route('https://overpass-api.de/**', overpass);
  await target.route('https://overpass.private.coffee/**', overpass);

  await target.route('https://api.transitous.org/**', (route) => {
    const url = new URL(route.request().url());
    log.transit.push(url.searchParams.toString());
    if (failTransit) {
      route.fulfill(json({ error: 'internal error' }, 500));
      return;
    }
    const [lat, lng] = url.searchParams.get('one').split(';').map(Number);
    const many = url.searchParams
      .get('many')
      .split(',')
      .map((p) => {
        const [mlat, mlng] = p.split(';').map(Number);
        return { lat: mlat, lng: mlng };
      });
    const TRANSIT_SPEED = 12;
    route.fulfill(
      json({
        street_durations: many.map(() => ({})),
        transit_durations: many.map((m) =>
          noTransitService ? [] : [{ duration: Math.round(haversine({ lat, lng }, m) / TRANSIT_SPEED / 60) * 60, transfers: 1 }],
        ),
      }),
    );
  });

  await target.route('https://tile.openstreetmap.org/**', (route) =>
    route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG }),
  );
  return log;
}

/**
 * Serve a fake Google Maps JS API (tests/e2e/fake-google-maps.js) instead of the real one.
 * `options` are exposed to it as window.__fakeGoogleOptions.
 */
export async function mockGoogle(target, options = {}) {
  const source = await fs.readFile(path.join(HERE, 'fake-google-maps.js'), 'utf8');
  const log = { scripts: [] };
  await target.route('https://maps.googleapis.com/maps/api/js**', (route) => {
    log.scripts.push(route.request().url());
    route.fulfill({
      status: 200,
      contentType: 'text/javascript',
      body: `window.__fakeGoogleOptions = ${JSON.stringify(options)};\n${source}`,
    });
  });
  return log;
}

/** Abort every other external request so tests never depend on the network. */
export async function blockExternal(target, allowedOrigins) {
  await target.route(
    (url) => !allowedOrigins.some((o) => url.href.startsWith(o)),
    (route) => route.abort('blockedbyclient'),
  );
}

/**
 * The share service (worker/share.js) at https://share.test, run as is over an
 * in-memory store. Pass the same `store` to a sender's and a recipient's app;
 * `failStore` makes storing fail, after `storeDelayMs`; `readDelayMs` slows reading, and
 * `failRead` makes it unreachable. `origin` is the app's (allowed) origin.
 */
export async function mockShare(target, { store = new Map(), failStore = false, storeDelayMs = 0, readDelayMs = 0, failRead = false, origin }) {
  const { default: worker } = await import('../../worker/share.js');
  const env = {
    ALLOWED_ORIGINS: origin,
    TTL_DAYS: '30',
    SHARES: {
      get: async (key) => store.get(key) ?? null,
      put: async (key, value) => void store.set(key, value),
      list: async ({ prefix }) => ({ keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }),
    },
  };
  const log = { stored: [], read: [] };
  await target.route('https://share.test/**', async (route) => {
    const req = route.request();
    const method = req.method();
    // The app's reports to the service's log aren't stores.
    const isReport = new URL(req.url()).pathname === '/log';
    if (isReport) (log.reports ??= []).push(req.postData());
    else (method === 'POST' ? log.stored : log.read).push(req.url());
    if (method === 'POST' && !isReport && storeDelayMs) await new Promise((resolve) => setTimeout(resolve, storeDelayMs));
    if (method === 'GET' && readDelayMs) await new Promise((resolve) => setTimeout(resolve, readDelayMs));
    if (method === 'GET' && failRead) {
      await route.abort('connectionrefused');
      return;
    }
    if (method === 'POST' && !isReport && failStore) {
      await route.fulfill({ status: 500, headers: { 'access-control-allow-origin': origin }, body: '{}' });
      return;
    }
    const response = await worker.fetch(
      new Request(req.url(), {
        method,
        headers: { Origin: req.headers().origin || origin, 'Content-Type': req.headers()['content-type'] || 'text/plain' },
        body: method === 'POST' ? req.postData() : undefined,
      }),
      env,
    );
    await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() });
  });
  return log;
}

/**
 * Google Firestore's REST API for shared results, over an in-memory `store`
 * (id -> document), answering as the security rules in the README do: get by
 * id, create once with exactly {v: 1, data: string ≤ 65536, expireAt within 31
 * days}, nothing else (no list, update or delete). `origin`: the app's.
 */
export async function mockFirestore(target, { store = new Map(), origin }) {
  const log = { created: [], read: [], refused: [] };
  const cors = { 'access-control-allow-origin': origin, vary: 'Origin' };
  const answer = (route, status, body) =>
    route.fulfill({ status, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  await target.route('https://firestore.googleapis.com/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === 'OPTIONS') {
      await route.fulfill({ status: 200, headers: { ...cors, 'access-control-allow-methods': 'GET, POST', 'access-control-allow-headers': 'content-type' } });
      return;
    }
    const m = url.pathname.match(/^\/v1\/projects\/[^/]+\/databases\/\(default\)\/documents\/shares(?:\/([^/]+))?$/);
    if (!m || !url.searchParams.get('key')) return answer(route, 404, { error: { code: 404, status: 'NOT_FOUND' } });
    const id = m[1] ? decodeURIComponent(m[1]) : null;
    if (req.method() === 'GET') {
      if (!id) return answer(route, 403, { error: { code: 403, status: 'PERMISSION_DENIED' } }); // no list
      log.read.push(id);
      return store.has(id) ? answer(route, 200, store.get(id)) : answer(route, 404, { error: { code: 404, status: 'NOT_FOUND' } });
    }
    if (req.method() === 'POST' && !id) {
      const docId = url.searchParams.get('documentId') || '';
      let fields = null;
      try {
        fields = JSON.parse(req.postData() || '{}').fields;
      } catch {
        // refused below
      }
      const keys = Object.keys(fields || {}).sort().join();
      const expireAt = Date.parse(fields?.expireAt?.timestampValue);
      const ok =
        /^[A-Za-z0-9_-]{12}$/.test(docId) &&
        keys === 'data,expireAt,v' &&
        fields.v?.integerValue === '1' &&
        typeof fields.data?.stringValue === 'string' &&
        fields.data.stringValue.length <= 65536 &&
        expireAt > Date.now() &&
        expireAt < Date.now() + 31 * 24 * 3600 * 1000;
      if (!ok) {
        log.refused.push(docId);
        return answer(route, 403, { error: { code: 403, status: 'PERMISSION_DENIED' } });
      }
      if (store.has(docId)) return answer(route, 409, { error: { code: 409, status: 'ALREADY_EXISTS' } });
      const doc = { name: `${url.pathname.slice(4)}/${docId}`, fields };
      store.set(docId, doc);
      log.created.push(docId);
      return answer(route, 200, doc);
    }
    return answer(route, 403, { error: { code: 403, status: 'PERMISSION_DENIED' } }); // no update or delete
  });
  return log;
}
