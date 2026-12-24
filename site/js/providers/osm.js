// Free provider built on OpenStreetMap data and public services:
//   Photon (komoot) – search-as-you-type and free-text lookup
//   Nominatim       – free-text lookup only while Photon is down (max 1 request/second;
//                     its policy forbids autocomplete, so it never serves suggestions)
//   OSRM (FOSSGIS)  – driving routes and travel-time tables (max 1 request/second)
//   Transitous      – public transit travel times (open-source, non-commercial use)
//   Overpass API    – meeting places around the midpoint (cached, one query per search);
//                     when it is busy (often), Photon lists the places nearest the midpoint
// No key, no billing. These are community-run servers, so requests are kept few and
// small, and addresses once found are remembered on the device (core/known-places.js).

import { ProviderRequestError, isAbortError } from './errors.js';
import { haversine, bearing } from '../core/geo.js';
import { closedOnShabbat, intervalsFromOsm, openFromOsm, parseOsmHours } from '../core/shabbat.js';
import { rememberPlace, recallPlace, recallMatching } from '../core/known-places.js';

const PHOTON_URL = 'https://photon.komoot.io/api/';
const PHOTON_REVERSE_URL = 'https://photon.komoot.io/reverse';
const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';
/**
 * After Photon fails, it's left alone this long: suggestions come from the addresses
 * remembered on the device, and a typed address from Nominatim. (A Photon that is
 * limiting this browser's requests stays shut for longer if asked again and again.)
 */
const PHOTON_REST_MS = 30 * 1000;
/** Suggestions shown, of the more asked for: Photon repeats a place (a city and its boundary, a street's pieces). */
const SUGGESTIONS_SHOWN = 6;
const SUGGESTIONS_ASKED = 12;
let photonFailedAt = -Infinity;
const OSRM_URLS = ['https://routing.openstreetmap.de/routed-car', 'https://router.project-osrm.org'];
/** A routing server that didn't answer is asked last for this long: a search takes several requests, one after the other. */
const OSRM_REST_MS = 5 * 60 * 1000;
/** How long to wait for a routing server while there's another one to ask. */
const OSRM_FIRST_TIMEOUT_MS = 10000;
const osrmFailedAt = new Map();
const TRANSITOUS_URL = 'https://api.transitous.org/api/experimental/one-to-many-intermodal';
// The public Overpass servers are often at capacity: one short try, then Photon
// (trying other Overpass mirrors in turn kept people waiting for minutes).
const OVERPASS_URL = 'https://overpass-api.de/api/interpreter';
const OVERPASS_TIMEOUT_MS = 12000;

/** Israel (and the West Bank), as west,south,east,north. */
const BBOX = [34.2, 29.45, 35.95, 33.35];
/** OSRM's demo server allows up to 100 coordinates per table request. */
const MAX_TABLE_COORDS = 100;
/** Transitous answers at most 128 destinations per one-to-many request. */
const MAX_TRANSIT_DESTINATIONS = 100;
const PLACES_PER_CATEGORY = 15;
/** Places kept per category (from Overpass or Photon), so a filter (e.g. Shabbat) still finds some among them. */
const CACHED_PER_CATEGORY = 60;
const OVERPASS_CACHE_TTL_MS = 6 * 3600 * 1000;
/**
 * Photon's places have no opening hours and no notability, so they are kept only
 * briefly; for as long, Overpass isn't asked again after it failed (each try can
 * cost the full 12 s).
 */
const PHOTON_CACHE_TTL_MS = 5 * 60 * 1000;
const OVERPASS_BACKOFF_MS = PHOTON_CACHE_TTL_MS;
/** Part of the cache key: bump it when cached places change shape (e.g. a new field, or more kept). */
const PLACES_CACHE_VERSION = 4;
let overpassFailedAt = -Infinity;

/**
 * Overpass selectors per category, and a Hebrew label per tag value.
 * Every selector also requires a name, so anonymous benches and lawns stay out.
 */
/**
 * Overpass selectors per category, in groups that each get their own output
 * budget: e.g. nature's many small spots (viewpoints, springs) can't crowd out
 * its reserves and national parks, which are mapped as areas.
 */
const CATEGORY_QUERIES = {
  cafe: [['nwr["amenity"~"^(cafe|ice_cream)$"]']],
  mall: [['nwr["shop"="mall"]']],
  park: [['nwr["leisure"="park"]']],
  nature: [
    ['nwr["tourism"="viewpoint"]', 'nwr["natural"="spring"]', 'nwr["tourism"="picnic_site"]'],
    ['nwr["leisure"="nature_reserve"]', 'nwr["boundary"="national_park"]', 'nwr["natural"="beach"]'],
  ],
  food: [['nwr["amenity"="restaurant"]']],
  attraction: [['nwr["tourism"~"^(attraction|museum|zoo|theme_park|aquarium)$"]']],
};

/**
 * The same categories as OSM tags, for Photon's nearest-places lookup, in the same
 * groups as CATEGORY_QUERIES: each group is asked for separately, so nature's many
 * small spots can't crowd out its reserves and national parks.
 */
const PHOTON_TAGS = {
  cafe: [['amenity:cafe', 'amenity:ice_cream']],
  mall: [['shop:mall']],
  park: [['leisure:park']],
  nature: [
    ['tourism:viewpoint', 'natural:spring', 'tourism:picnic_site'],
    ['leisure:nature_reserve', 'boundary:national_park', 'natural:beach'],
  ],
  food: [['amenity:restaurant']],
  attraction: [['tourism:attraction', 'tourism:museum', 'tourism:zoo', 'tourism:theme_park', 'tourism:aquarium']],
};

/** Which category a place belongs to, in priority order (first match wins). */
const CATEGORY_RULES = [
  ['cafe', (t) => /^(cafe|ice_cream)$/.test(t.amenity)],
  ['mall', (t) => t.shop === 'mall'],
  ['food', (t) => t.amenity === 'restaurant'],
  [
    'nature',
    (t) =>
      t.tourism === 'viewpoint' ||
      t.leisure === 'nature_reserve' ||
      t.boundary === 'national_park' ||
      t.natural === 'spring' ||
      t.natural === 'beach' ||
      t.tourism === 'picnic_site',
  ],
  ['attraction', (t) => /^(attraction|museum|zoo|theme_park|aquarium)$/.test(t.tourism)],
  ['park', (t) => t.leisure === 'park'],
];

const TAG_LABELS = {
  'amenity=cafe': 'בית קפה',
  'amenity=ice_cream': 'גלידריה',
  'shop=mall': 'קניון',
  'leisure=park': 'פארק',
  'tourism=viewpoint': 'נקודת תצפית',
  'leisure=nature_reserve': 'שמורת טבע',
  'boundary=national_park': 'גן לאומי',
  'natural=spring': 'מעיין',
  'natural=beach': 'חוף',
  'tourism=picnic_site': 'אתר פיקניק',
  'amenity=restaurant': 'מסעדה',
  'tourism=attraction': 'אטרקציה',
  'tourism=museum': 'מוזיאון',
  'tourism=zoo': 'גן חיות',
  'tourism=theme_park': 'פארק שעשועים',
  'tourism=aquarium': 'אקווריום',
};

const TAG_KEYS = ['amenity', 'shop', 'leisure', 'tourism', 'boundary', 'natural'];

// ------------------------------------------------------------------ fetching

/** An AbortSignal that fires on the caller's signal or after `ms`, whichever is first. */
function timeoutSignal(signal, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms);
  const onAbort = () => controller.abort(signal.reason);
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    done: () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

async function fetchJson(url, { signal, timeoutMs = 20000, ...init } = {}) {
  const { signal: combined, done } = timeoutSignal(signal, timeoutMs);
  const host = new URL(url).host;
  try {
    const response = await fetch(url, { ...init, signal: combined });
    if (!response.ok) {
      throw new ProviderRequestError(`${host} answered ${response.status}`, { status: response.status });
    }
    return await response.json();
  } catch (err) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (err instanceof ProviderRequestError) throw err;
    throw new ProviderRequestError(`Request to ${host} failed: ${err?.message || err}`, { cause: err });
  } finally {
    done();
  }
}

/**
 * Serialises calls and keeps at least `gapMs` between their starts, for servers
 * whose policy caps the request rate (OSRM: 1 request/second).
 */
function rateLimited(gapMs) {
  let last = 0;
  let queue = Promise.resolve();
  return (fn) => {
    const run = queue.then(async () => {
      const wait = last + gapMs - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      last = Date.now();
      return fn();
    });
    queue = run.catch(() => {});
    return run;
  };
}

const osrmGate = rateLimited(1000);
const nominatimGate = rateLimited(1100);

/** Whether a server is down or busy (no answer, too many requests, its own error), rather than refusing this request. */
const isServerDown = (err) => !err.status || err.status === 429 || err.status >= 500;

/**
 * Ask a routing server for `path`, then the next one if it fails; give up with a Hebrew
 * message for the user. Which server is chosen only when the request's turn comes, so
 * the ones that waited behind a server that didn't answer don't wait for it too.
 */
async function osrmFetch(path, userMessage) {
  const left = [...OSRM_URLS];
  let lastError;
  let cutShort = null; // a server that may only be slow
  while (left.length) {
    let base;
    let timeoutMs;
    try {
      const data = await osrmGate(() => {
        const working = left.find((url) => !(Date.now() - osrmFailedAt.get(url) < OSRM_REST_MS));
        base = working ?? left[0];
        left.splice(left.indexOf(base), 1);
        if (left.length) timeoutMs = OSRM_FIRST_TIMEOUT_MS;
        return fetchJson(`${base}${path}`, { timeoutMs });
      });
      osrmFailedAt.delete(base);
      return data;
    } catch (err) {
      if (isAbortError(err)) throw err;
      if (isServerDown(err)) osrmFailedAt.set(base, Date.now());
      lastError = err;
      const timedOut = err.cause?.name === 'TimeoutError';
      if (timedOut && timeoutMs) cutShort = base;
      // The others turned it down at once: back to the one that wasn't given its full time.
      else if (!timedOut && !left.length && cutShort) {
        left.push(cutShort);
        cutShort = null;
      }
      console.warn(`${base} failed${left.length ? ', trying the next server' : ''}`, err);
    }
  }
  const err = new ProviderRequestError(lastError?.message || 'all servers failed', { cause: lastError });
  err.userMessage = userMessage;
  throw err;
}

// ------------------------------------------------------------------ geocoding

/** A street (rather than a town, a neighbourhood or a place named like one). */
const isStreet = (props) => props.type === 'street' || props.osm_key === 'highway';

/**
 * Where a result is: "השומר, ראשון לציון, מחוז המרכז". What its title already says is
 * left out of its line ("ירושלים / מחוז ירושלים"), but a street keeps its town even when
 * they share the name: the street ירושלים in ירושלים.
 */
function photonLabel(props, title) {
  const parts = [];
  const add = (v) => {
    if (v && !parts.includes(v)) parts.push(v);
  };
  if (props.street) add(props.housenumber ? `${props.street} ${props.housenumber}` : props.street);
  add(props.district);
  add(props.city || props.town || props.village);
  add(props.state);
  return (isStreet(props) ? parts : parts.filter((p) => p !== title)).join(', ');
}

/**
 * Photon's answer as suggestions, each place once: Photon lists a city twice (the
 * place and its boundary) and a street once per piece of it, which read the same.
 * A street says so ("רחוב · …"), so the street ירושלים doesn't pass for the city,
 * and goes into the field with its town ("ירושלים, ראשון לציון"); so does an address
 * ("הרצל 10, חיפה"), which many towns have.
 * -> [{title, subtitle, value, lat, lng}]
 */
export function parsePhoton(data) {
  const seen = new Set();
  const results = [];
  for (const f of data?.features || []) {
    if (f.geometry?.type !== 'Point' || !Array.isArray(f.geometry.coordinates)) continue;
    const [lng, lat] = f.geometry.coordinates;
    const props = f.properties || {};
    const title = props.name || [props.street, props.housenumber].filter(Boolean).join(' ') || props.city || '';
    if (!title || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const street = isStreet(props);
    const where = photonLabel(props, title);
    const subtitle = street ? ['רחוב', where].filter(Boolean).join(' · ') : where;
    const key = `${title}\n${subtitle}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const town = props.city || props.town || props.village;
    const address = !props.name && Boolean(props.housenumber);
    const value = (street || address) && town ? `${title}, ${town}` : title;
    results.push({ title, subtitle, value, lat, lng });
  }
  return results;
}

const photonCache = new Map();

async function photonSearch(query, { limit, signal }) {
  // lang=default returns OSM's local `name` (Hebrew in Israel). Without it Photon
  // follows Accept-Language and a he-IL browser gets English names; 'he' itself is
  // rejected (HTTP 400). Unknown parameters are rejected too, so keep to these.
  const params = new URLSearchParams({ q: query, limit: String(limit), lang: 'default', bbox: BBOX.join(',') });
  const url = `${PHOTON_URL}?${params}`;
  if (photonCache.size > 200) photonCache.clear();
  if (!photonCache.has(url)) {
    if (Date.now() - photonFailedAt < PHOTON_REST_MS) throw new ProviderRequestError('Photon failed moments ago; not asked again yet');
    const pending = fetchJson(url, { signal, timeoutMs: 10000 });
    photonCache.set(url, pending);
    // A lookup cancelled while in flight (the user typed on) is forgotten at once,
    // so asking the same again right away (after a trailing space) sends a new
    // request instead of getting the cancelled one. One that finished is kept;
    // one that failed is forgotten, and Photon is left to rest for a while.
    const forget = () => {
      if (photonCache.get(url) === pending) photonCache.delete(url);
    };
    signal?.addEventListener('abort', forget, { once: true });
    pending.then(
      () => signal?.removeEventListener('abort', forget),
      (err) => {
        forget();
        if (!isAbortError(err) && !signal?.aborted) photonFailedAt = Date.now();
      },
    );
  }
  return parsePhoton(await photonCache.get(url));
}

/** A free-text lookup on Nominatim, for when Photon is down: the best match, or null. */
async function nominatimSearch(query) {
  const [west, south, east, north] = BBOX;
  const params = new URLSearchParams({
    q: query,
    format: 'jsonv2',
    limit: '1',
    countrycodes: 'il,ps',
    viewbox: [west, north, east, south].join(','),
    bounded: '1',
    'accept-language': 'he',
  });
  const data = await nominatimGate(() => fetchJson(`${NOMINATIM_URL}?${params}`, { timeoutMs: 10000 }));
  const hit = Array.isArray(data) ? data[0] : null;
  const lat = Number(hit?.lat);
  const lng = Number(hit?.lon);
  return hit && Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
}

/**
 * Free text -> coordinates: as found before on this device, else from Photon, else
 * (Photon down) from Nominatim. Null when the text isn't found; throws when neither
 * service answers.
 */
async function geocodeText(text) {
  const known = recallPlace(text);
  if (known) return known;
  let found;
  try {
    const [first] = await photonSearch(text, { limit: 1 });
    found = first ? { lat: first.lat, lng: first.lng } : null;
  } catch (photonErr) {
    if (isAbortError(photonErr)) throw photonErr;
    console.warn('Photon failed, looking the address up on Nominatim', photonErr);
    try {
      found = await nominatimSearch(text);
    } catch (err) {
      if (isAbortError(err)) throw err;
      const failed = new ProviderRequestError(`Photon and Nominatim failed: ${err.message}`, { cause: err });
      failed.userMessage = 'שירות החיפוש החינמי לא זמין כרגע. כדאי לנסות שוב בעוד דקה.';
      throw failed;
    }
  }
  if (found) rememberPlace(text, found);
  return found;
}

/**
 * Suggestions while typing: Photon's, or while Photon is down, the addresses found
 * before on this device that match (Nominatim can't be asked: its policy forbids it).
 */
async function suggestText(query, { signal } = {}) {
  try {
    return (await photonSearch(query, { limit: SUGGESTIONS_ASKED, signal })).slice(0, SUGGESTIONS_SHOWN);
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) throw err;
    const known = recallMatching(query, SUGGESTIONS_SHOWN);
    if (!known.length) throw err;
    return known.map((p) => ({ title: p.label, subtitle: 'חיפשת כבר', value: p.label, lat: p.lat, lng: p.lng }));
  }
}

// -------------------------------------------------------------------- routing

const lngLat = (p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`;

/**
 * Driving routes from a to b, best first: through the `via` points in order,
 * or with up to two `alternatives` (OSRM gives those only without via points).
 */
async function osrmRoutes(a, b, { via = [], alternatives = false } = {}) {
  const points = [a, ...via, b];
  let params = 'overview=full&geometries=geojson&annotations=duration';
  if (via.length) {
    // A via point on a divided road snaps to the carriageway going the way the
    // route goes there (between the way in and the way out), not the other one,
    // which would mean a U-turn.
    const bearings = points.map((p, i) => {
      if (i === 0 || i === points.length - 1) return '';
      const [into, out] = [bearing(points[i - 1], p), bearing(p, points[i + 1])].map((d) => (d * Math.PI) / 180);
      const x = Math.cos(into) + Math.cos(out);
      const y = Math.sin(into) + Math.sin(out);
      const heading = Math.hypot(x, y) < 1e-6 ? out : Math.atan2(y, x);
      return `${Math.round(((heading * 180) / Math.PI + 360) % 360)},90`;
    });
    params += `&bearings=${bearings.join(';')}`;
  } else if (alternatives) {
    params += '&alternatives=3';
  }
  const data = await osrmFetch(
    `/route/v1/driving/${points.map(lngLat).join(';')}?${params}`,
    'לא הצלחנו לחשב את הדרך כרגע. כדאי לנסות שוב בעוד דקה.',
  );
  if (data.code !== 'Ok' || !data.routes?.length) return [];
  return data.routes.map((r) => {
    const path = r.geometry.coordinates.map(([lng, lat]) => ({ lat, lng }));
    const durations = (r.legs || []).flatMap((leg) => leg.annotation?.duration || []);
    let timeline;
    if (durations.length === path.length - 1) {
      timeline = [0];
      for (const d of durations) timeline.push(timeline[timeline.length - 1] + Math.max(0, d));
    }
    return { path, timeline, distanceMeters: r.distance, durationSec: r.duration };
  });
}

async function osrmTable(origins, destinations) {
  const result = origins.map(() => new Array(destinations.length).fill(null));
  const perChunk = Math.max(1, MAX_TABLE_COORDS - origins.length);
  for (let start = 0; start < destinations.length; start += perChunk) {
    const dests = destinations.slice(start, start + perChunk);
    const coords = [...origins, ...dests].map(lngLat).join(';');
    const sources = origins.map((_, i) => i).join(';');
    const targets = dests.map((_, j) => origins.length + j).join(';');
    const data = await osrmFetch(
      `/table/v1/driving/${coords}?sources=${sources}&destinations=${targets}&annotations=duration`,
      'לא הצלחנו לחשב זמני נסיעה כרגע. כדאי לנסות שוב בעוד דקה.',
    );
    if (data.code !== 'Ok') throw new ProviderRequestError(`OSRM table: ${data.code}`);
    data.durations.forEach((row, i) => {
      row.forEach((sec, j) => {
        result[i][start + j] = Number.isFinite(sec) ? sec : null;
      });
    });
    // Where each destination met the road: OSRM snaps a point to the nearest road
    // however far it is (a point at sea gets the shore's times), so say where.
    (data.destinations || []).forEach((w, j) => {
      if (Array.isArray(w?.location) && Number.isFinite(w.distance)) {
        result.snapped ??= new Array(destinations.length).fill(null);
        result.snapped[start + j] = { lat: w.location[1], lng: w.location[0], distance: w.distance };
      }
    });
  }
  return result;
}

// -------------------------------------------------------------------- transit

const latSemiLng = (p) => `${p.lat.toFixed(6)};${p.lng.toFixed(6)}`;

/**
 * Public transit times from Transitous (MOTIS one-to-many-intermodal): the
 * fastest of the transit options and walking, or null when neither exists.
 */
export function parseOneToMany(data, count) {
  return Array.from({ length: count }, (_, i) => {
    const options = (data.transit_durations?.[i] || []).map((o) => o?.duration).filter(Number.isFinite);
    const walk = data.street_durations?.[i]?.duration;
    if (Number.isFinite(walk)) options.push(walk);
    return options.length ? Math.min(...options) : null;
  });
}

async function transitTimes(origins, destinations, departure) {
  const result = [];
  for (const origin of origins) {
    const row = new Array(destinations.length).fill(null);
    for (let start = 0; start < destinations.length; start += MAX_TRANSIT_DESTINATIONS) {
      const chunk = destinations.slice(start, start + MAX_TRANSIT_DESTINATIONS);
      const params = new URLSearchParams({
        one: latSemiLng(origin),
        many: chunk.map(latSemiLng).join(','),
        time: (departure || new Date()).toISOString(),
        maxTravelTime: '240', // minutes
        maxPreTransitTime: '1200', // seconds of walking to the first stop
        maxPostTransitTime: '1200',
        maxDirectTime: '1800', // walking the whole way, up to 30 minutes
      });
      const data = await fetchJson(`${TRANSITOUS_URL}?${params}`, { timeoutMs: 45000 });
      parseOneToMany(data, chunk.length).forEach((t, i) => {
        row[start + i] = t;
      });
    }
    result.push(row);
  }
  return result;
}

// --------------------------------------------------------------------- places

/**
 * Each selector group is output twice, each capped: once for an inner ring and
 * once for the whole circle. Overpass cuts a capped output in its storage order,
 * which is one corner of the circle – not the places nearest the center – so in
 * a dense city the inner ring is what keeps the closest places in the answer.
 */
export function buildOverpassQuery(center, radius, categoryIds) {
  const at = `${center.lat.toFixed(6)},${center.lng.toFixed(6)}`;
  const outer = Math.round(radius);
  // A fixed small ring always holds the very nearest places, a middle ring
  // scales with the trip, and the whole circle catches notable places further out.
  const rings = [...new Set([Math.min(radius, 600), Math.min(radius, Math.max(800, radius / 3)), radius].map(Math.round))];
  const blocks = [];
  for (const id of categoryIds) {
    for (const group of CATEGORY_QUERIES[id] || []) {
      const union = (r) => `(${group.map((sel) => `${sel}["name"](around:${r},${at});`).join('')})`;
      for (const r of rings) blocks.push(`${union(r)};out tags center qt ${r === outer ? 150 : 100};`);
    }
  }
  return `[out:json][timeout:25];${blocks.join('')}`;
}

/** The first category (in priority order) that the tags match among those asked for. */
function categoryOf(tags, wanted) {
  for (const [id, test] of CATEGORY_RULES) if (wanted.has(id) && test(tags)) return id;
  return null;
}

function typeLabelOf(tags) {
  for (const key of TAG_KEYS) {
    const label = TAG_LABELS[`${key}=${tags[key]}`];
    if (label) return label;
  }
  return undefined;
}

function addressOf(tags) {
  const street = tags['addr:street'] ? [tags['addr:street'], tags['addr:housenumber']].filter(Boolean).join(' ') : '';
  return [street, tags['addr:city']].filter(Boolean).join(', ') || undefined;
}

/**
 * OSM has no ratings, so rank by how "notable" a place looks (Wikidata entry,
 * website, opening hours) and then by distance from the midpoint.
 */
function notability(tags) {
  let score = 0;
  if (tags.wikidata || tags.wikipedia) score += 3;
  if (tags.website || tags['contact:website']) score += 1;
  if (tags.opening_hours) score += 1;
  if (tags['name:en']) score += 0.5;
  return score;
}

export function parseOverpass(data, center, categoryIds, perCategory = PLACES_PER_CATEGORY) {
  const wanted = new Set(categoryIds);
  const byCategory = new Map();
  const seen = new Set();
  for (const el of data.elements || []) {
    const tags = el.tags || {};
    const lat = el.lat ?? el.center?.lat;
    const lng = el.lon ?? el.center?.lon;
    const name = tags['name:he'] || tags.name;
    const category = categoryOf(tags, wanted);
    const key = `${el.type}-${el.id}`;
    // The inner and outer rings overlap, so the same element can come twice.
    if (seen.has(key)) continue;
    seen.add(key);
    if (!name || !Number.isFinite(lat) || !Number.isFinite(lng) || !category) continue;
    const place = {
      id: `osm-${el.type}-${el.id}`,
      name,
      lat,
      lng,
      category,
      typeLabel: typeLabelOf(tags),
      // The hours, not whether it's open: places are cached for hours, and shared.
      ...(parseOsmHours(tags.opening_hours) && { hours: tags.opening_hours.trim() }),
      closedOnShabbat: closedOnShabbat(intervalsFromOsm(tags.opening_hours)),
      address: addressOf(tags),
      source: 'osm',
      rank: haversine(center, { lat, lng }) / 1000 - notability(tags),
    };
    if (!byCategory.has(category)) byCategory.set(category, []);
    byCategory.get(category).push(place);
  }
  const out = [];
  for (const list of byCategory.values()) {
    list.sort((x, y) => x.rank - y.rank);
    for (const { rank, ...place } of list.slice(0, perCategory)) out.push(place);
  }
  return out;
}

/** A place with `openNow` worked out from its OpenStreetMap hours at `date` (null when unknown). */
export function withOpenNow(place, date) {
  return { ...place, openNow: place.hours ? openFromOsm(place.hours, date) : null };
}

const CACHE_PREFIX = 'inthemiddle.overpass.';
const cacheKeyOf = (query) => `${CACHE_PREFIX}v${PLACES_CACHE_VERSION}:${query}`;
const isFresh = (hit) => hit && Date.now() - hit.t < (hit.ttl || OVERPASS_CACHE_TTL_MS);

function cacheGet(key) {
  try {
    const hit = JSON.parse(sessionStorage.getItem(key));
    return isFresh(hit) ? hit.v : null;
  } catch {
    return null;
  }
}

/** A cache entry's { t, ttl }, read from its start only: the places after them can be long. */
function entryTimes(raw) {
  const end = raw.indexOf(',"v":');
  return JSON.parse(end < 0 ? raw : `${raw.slice(0, end)}}`);
}

/**
 * Removes the cached places that expired or belong to another PLACES_CACHE_VERSION
 * (nothing else ever does, and the storage is small), and returns the rest as
 * { key, t, size }, oldest first.
 */
function pruneCache() {
  const current = cacheKeyOf('');
  const kept = [];
  try {
    const keys = [];
    for (let i = 0; i < sessionStorage.length; i++) keys.push(sessionStorage.key(i));
    for (const key of keys) {
      if (!key?.startsWith(CACHE_PREFIX)) continue;
      const raw = key.startsWith(current) ? sessionStorage.getItem(key) : null;
      let hit = null;
      try {
        hit = raw && entryTimes(raw);
      } catch {
        // Unreadable: removed below.
      }
      if (isFresh(hit)) kept.push({ key, t: hit.t, size: key.length + raw.length });
      else sessionStorage.removeItem(key);
    }
  } catch {
    // Storage disabled or unreadable: nothing to tidy.
  }
  return kept.sort((x, y) => x.t - y.t);
}

function cacheSet(key, value, ttl) {
  const entry = JSON.stringify({ t: Date.now(), ttl, v: value });
  const kept = pruneCache();
  try {
    sessionStorage.setItem(key, entry);
  } catch {
    // Storage full: the oldest places kept make room for these, then one more try.
    try {
      let freed = 0;
      for (const old of kept) {
        if (freed >= key.length + entry.length) break;
        sessionStorage.removeItem(old.key);
        freed += old.size;
      }
      sessionStorage.setItem(key, entry);
    } catch {
      // Still full, or storage disabled: just don't cache.
    }
  }
}

/**
 * Each category's first `max` places that pass `keep`, in order. `keep` isn't asked
 * about a place once its category is full: the app's filter notes what it drops.
 */
function capPerCategory(places, keep, max = PLACES_PER_CATEGORY) {
  const taken = new Map();
  return places.filter((p) => {
    const n = taken.get(p.category) || 0;
    if (n >= max || !keep(p)) return false;
    taken.set(p.category, n + 1);
    return true;
  });
}

/** {places, complete}: complete is false when some of the requests for them failed. */
async function overpassPlaces(center, radius, categoryIds) {
  // Round the center (~100 m) so repeating a search reuses the cached answer:
  // Overpass asks apps to keep their load on the public servers small.
  const rounded = { lat: Math.round(center.lat * 1000) / 1000, lng: Math.round(center.lng * 1000) / 1000 };
  const query = buildOverpassQuery(rounded, radius, categoryIds);
  const cacheKey = cacheKeyOf(query);
  const cached = cacheGet(cacheKey);
  if (cached) return { places: cached, complete: true };
  let places;
  let complete = true;
  let ttl = OVERPASS_CACHE_TTL_MS;
  const resting = Date.now() - overpassFailedAt < OVERPASS_BACKOFF_MS;
  try {
    if (resting) throw new ProviderRequestError('Overpass failed moments ago; not asked again yet');
    const json = await fetchJson(OVERPASS_URL, {
      method: 'POST',
      body: new URLSearchParams({ data: query }),
      timeoutMs: OVERPASS_TIMEOUT_MS,
    });
    // Timeouts and out-of-memory come back as HTTP 200 with a `remark`.
    if (/error/i.test(json.remark || '')) throw new ProviderRequestError(`Overpass: ${json.remark}`);
    places = parseOverpass(json, rounded, categoryIds, CACHED_PER_CATEGORY);
  } catch (err) {
    if (isAbortError(err)) throw err;
    if (!resting) {
      overpassFailedAt = Date.now();
      console.warn('Overpass failed, asking Photon for the nearest places', err);
    }
    try {
      ({ places, complete } = await photonPlaces(rounded, radius, categoryIds));
      // A category whose request failed isn't cached as "nothing there".
      ttl = complete ? PHOTON_CACHE_TTL_MS : 0;
    } catch (photonErr) {
      const failed = new ProviderRequestError(`Overpass and Photon failed: ${photonErr.message}`, { cause: photonErr });
      failed.userMessage = 'שרת המקומות החינמי עמוס כרגע. כדאי לנסות שוב בעוד דקה.';
      throw failed;
    }
  }
  // Only the few places kept are cached: raw answers can be large.
  if (ttl) cacheSet(cacheKey, places, ttl);
  return { places, complete };
}

const OSM_TYPES = { N: 'node', W: 'way', R: 'relation' };

/**
 * The places of each category nearest the center, from Photon (one request per
 * group of PHOTON_TAGS). Photon only gives a place's main tag, so they are shaped
 * as Overpass elements and ranked by parseOverpass, by distance. Returns
 * {places, complete}: complete is false when some request failed.
 */
async function photonPlaces(center, radius, categoryIds) {
  const asks = categoryIds.flatMap((id) => (PHOTON_TAGS[id] || []).map((tags) => ({ id, tags })));
  const settled = await Promise.allSettled(
    asks.map(async ({ tags }) => {
      const params = new URLSearchParams({
        lat: center.lat.toFixed(5),
        lon: center.lng.toFixed(5),
        radius: String(Math.max(1, Math.ceil(radius / 1000))), // km
        limit: '30',
        lang: 'default', // OSM's local names (Hebrew), as in photonSearch
      });
      for (const tag of tags) params.append('osm_tag', tag);
      const data = await fetchJson(`${PHOTON_REVERSE_URL}?${params}`, { timeoutMs: 12000 });
      return data.features || [];
    }),
  );
  // One busy or slow request doesn't cost the others' places.
  const failed = settled.filter((r) => r.status === 'rejected');
  if (failed.length && failed.length === settled.length) throw failed[0].reason;
  const asElement = (f) => {
    const p = f.properties || {};
    const [lon, lat] = f.geometry?.coordinates || [];
    return {
      type: OSM_TYPES[p.osm_type] || p.osm_type,
      id: p.osm_id,
      lat,
      lon,
      tags: { name: p.name, [p.osm_key]: p.osm_value, 'addr:street': p.street, 'addr:housenumber': p.housenumber, 'addr:city': p.city },
    };
  };
  // Each group's places, nearest first; a category with several groups takes them in turns.
  // All are kept: the caller's filter runs before the cut to PLACES_PER_CATEGORY.
  const byCategory = new Map();
  settled.forEach((r, i) => {
    if (r.status !== 'fulfilled') return;
    const { id } = asks[i];
    const list = parseOverpass({ elements: r.value.map(asElement) }, center, [id], CACHED_PER_CATEGORY);
    byCategory.set(id, [...(byCategory.get(id) || []), list]);
  });
  const seen = new Set();
  const places = [];
  for (const lists of byCategory.values()) {
    let taken = 0;
    for (let i = 0; taken < CACHED_PER_CATEGORY && lists.some((l) => i < l.length); i++) {
      for (const list of lists) {
        const place = list[i];
        if (!place || seen.has(place.id) || taken >= CACHED_PER_CATEGORY) continue;
        seen.add(place.id);
        taken++;
        // Photon gives no opening hours: "closed on Shabbat" can't be told for these.
        places.push({ ...place, hoursUnknown: true });
      }
    }
  }
  return { places, complete: !failed.length };
}

// ------------------------------------------------------------------- provider

export function createOsmProvider() {
  return {
    id: 'osm',
    supportsTransit: true,
    maxCandidates: 40,
    attributionHtml:
      '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap contributors</a> · ' +
      'חיפוש: <a href="https://photon.komoot.io" target="_blank" rel="noopener">Photon</a> או <a href="https://nominatim.org" target="_blank" rel="noopener">Nominatim</a> · ' +
      'ניתוב: <a href="https://routing.openstreetmap.de/about.html" target="_blank" rel="noopener">OSRM (FOSSGIS)</a> · ' +
      'תחבורה ציבורית: <a href="https://transitous.org/sources/" target="_blank" rel="noopener">Transitous ומקורותיו</a> · ' +
      'מקומות: <a href="https://overpass-api.de" target="_blank" rel="noopener">Overpass API</a> או Photon · ' +
      '<a href="https://www.openstreetmap.org/fixthemap" target="_blank" rel="noopener">דיווח על טעות במפה</a>',
    suggestFooter: '© OpenStreetMap',

    async ready() {},

    async suggest(query, { signal } = {}) {
      const results = await suggestText(query, { signal });
      return results.map((r) => ({
        title: r.title,
        subtitle: r.subtitle,
        value: r.value,
        resolve: async () => {
          // Picked: the text it puts in the field finds the same place next time,
          // even with Photon down (on Nominatim it might find another).
          rememberPlace(r.value, r);
          return { label: r.value, lat: r.lat, lng: r.lng, source: 'osm' };
        },
      }));
    },

    async geocode(text) {
      const found = await geocodeText(text);
      return found ? { label: text, lat: found.lat, lng: found.lng, source: 'osm' } : null;
    },

    route: async (a, b) => (await osrmRoutes(a, b))[0] || null,
    routes: (a, b, options) => osrmRoutes(a, b, options),

    async travelTimes(origins, destinations, mode, { departure } = {}) {
      if (!destinations.length) return origins.map(() => []);
      return mode === 'transit' ? transitTimes(origins, destinations, departure) : osrmTable(origins, destinations);
    },

    // The caller's filter runs before each category is cut to PLACES_PER_CATEGORY,
    // so places it drops don't take the room of ones it keeps.
    async searchPlaces(center, radius, categoryIds, { keep = () => true } = {}) {
      const { places, complete } = await overpassPlaces(center, radius, categoryIds);
      const now = new Date(Date.now());
      const kept = capPerCategory(places.map((p) => withOpenNow(p, now)), keep);
      if (!complete) kept.partial = true;
      return kept;
    },

    async createMap(container, options) {
      const { createLeafletMap } = await import('../ui/map-leaflet.js');
      return createLeafletMap(container, options);
    },
  };
}
