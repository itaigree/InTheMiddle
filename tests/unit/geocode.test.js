import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOsmProvider, parsePhoton } from '../../site/js/providers/osm.js';
import { rememberPlace, recallPlace, recallMatching, normalizeText } from '../../site/js/core/known-places.js';

// localStorage, the clock and the free search services (Photon, Nominatim), all faked.
// osm.js keeps Photon's rest and its answers between calls (as a page does), so each
// test moves the clock on and asks for text no other test asked for.
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
const clock = { now: Date.parse('2026-12-12T10:00:00Z') };
Date.now = () => clock.now;
const MIN = 60 * 1000;

const services = { photonUp: true, nominatimUp: true, photon: [], nominatim: [] };
const feature = (lng, lat, properties) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [lng, lat] }, properties });
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
globalThis.fetch = async (url) => {
  const u = new URL(String(url));
  const q = u.searchParams.get('q');
  if (u.host === 'photon.komoot.io') {
    services.photon.push(q);
    if (!services.photonUp) return json({ message: 'busy' }, 503);
    if (q.includes('לא קיים')) return json({ features: [] });
    return json({ features: [feature(34.78, 32.08, { name: q, type: 'city', state: 'מחוז תל אביב' })] });
  }
  if (u.host === 'nominatim.openstreetmap.org') {
    services.nominatim.push(q);
    assert.equal(u.searchParams.get('limit'), '1');
    assert.equal(u.searchParams.get('bounded'), '1');
    if (!services.nominatimUp) return json({ error: 'busy' }, 503);
    return json(q.includes('לא קיים') ? [] : [{ lat: '31.25', lon: '34.79', display_name: q }]);
  }
  throw new Error(`unexpected request to ${u.host}`);
};

function reset({ photonUp = true, nominatimUp = true } = {}) {
  clock.now += 10 * MIN; // past Photon's rest from any earlier test
  store.clear();
  Object.assign(services, { photonUp, nominatimUp, photon: [], nominatim: [] });
}

const osm = createOsmProvider();

test('parsePhoton: each place once, and a street says so and keeps its town', () => {
  const data = {
    features: [
      feature(35.2258, 31.7788, { osm_key: 'place', type: 'city', name: 'ירושלים', state: 'מחוז ירושלים' }),
      // The city's boundary: the same name and line, so it's the same suggestion.
      feature(35.2188, 31.7885, { osm_key: 'place', type: 'other', name: 'ירושלים', city: 'ירושלים', state: 'מחוז ירושלים' }),
      feature(34.8308, 31.9595, { osm_key: 'highway', type: 'street', name: 'ירושלים', district: 'נרקיסים', city: 'ראשון לציון', state: 'מחוז המרכז' }),
      // Another piece of the same street.
      feature(34.8326, 31.9594, { osm_key: 'highway', type: 'street', name: 'ירושלים', district: 'נרקיסים', city: 'ראשון לציון', state: 'מחוז המרכז' }),
      // The street ירושלים in ירושלים: not the city, though its line would read the same.
      feature(35.21, 31.78, { osm_key: 'highway', type: 'street', name: 'ירושלים', city: 'ירושלים', state: 'מחוז ירושלים' }),
      { type: 'Feature', geometry: { type: 'Polygon', coordinates: [] }, properties: { name: 'שטח' } },
      feature(34.8, 32.1, {}),
    ],
  };
  assert.deepEqual(
    parsePhoton(data).map(({ title, subtitle, value }) => [title, subtitle, value]),
    [
      ['ירושלים', 'מחוז ירושלים', 'ירושלים'],
      ['ירושלים', 'רחוב · נרקיסים, ראשון לציון, מחוז המרכז', 'ירושלים, ראשון לציון'],
      ['ירושלים', 'רחוב · ירושלים, מחוז ירושלים', 'ירושלים, ירושלים'],
    ],
  );
  assert.deepEqual(parsePhoton(data)[0], { title: 'ירושלים', subtitle: 'מחוז ירושלים', value: 'ירושלים', lat: 31.7788, lng: 35.2258 });
  assert.deepEqual(parsePhoton({}), []);
});

test('parsePhoton: an address goes into the field with its town, and its line doesn\'t repeat it', () => {
  // As Photon gives a house: no name of its own.
  const house = (lng, lat, city, extra = {}) => feature(lng, lat, { osm_key: 'building', type: 'house', street: 'הרצל', housenumber: '10', city, state: 'מחוז', ...extra });
  const named = feature(34.99, 32.8, { osm_key: 'amenity', type: 'house', name: 'קפה הרצל', street: 'הרצל', housenumber: '10', city: 'חיפה', state: 'מחוז חיפה' });
  assert.deepEqual(
    parsePhoton({ features: [house(34.99, 32.8, 'חיפה', { district: 'הדר' }), house(34.77, 32.06, 'תל אביב-יפו'), house(34.8, 31.9), named] }).map(({ title, subtitle, value }) => [title, subtitle, value]),
    [
      ['הרצל 10', 'הדר, חיפה, מחוז', 'הרצל 10, חיפה'],
      ['הרצל 10', 'תל אביב-יפו, מחוז', 'הרצל 10, תל אביב-יפו'],
      ['הרצל 10', 'מחוז', 'הרצל 10'],
      ['קפה הרצל', 'הרצל 10, חיפה, מחוז חיפה', 'קפה הרצל'],
    ],
  );
});

test('geocode: Photon first, and the address is remembered, so it is found again without asking', async () => {
  reset();
  const found = await osm.geocode('חולון');
  assert.deepEqual(found, { label: 'חולון', lat: 32.08, lng: 34.78, source: 'osm' });
  assert.deepEqual(services.photon, ['חולון']);
  // Again, written a little differently: no request at all.
  assert.deepEqual(await osm.geocode('  חולון '), { label: '  חולון ', lat: 32.08, lng: 34.78, source: 'osm' });
  assert.equal(services.photon.length, 1);
  assert.equal(services.nominatim.length, 0);
});

test('geocode: Photon down → Nominatim finds it; Photon rests a while before it is asked again', async () => {
  reset({ photonUp: false });
  assert.deepEqual(await osm.geocode('באר שבע'), { label: 'באר שבע', lat: 31.25, lng: 34.79, source: 'osm' });
  assert.deepEqual(services.photon, ['באר שבע']);
  assert.deepEqual(services.nominatim, ['באר שבע']);
  // A moment later Photon isn't asked again: straight to Nominatim.
  clock.now += 10 * 1000;
  assert.ok(await osm.geocode('אשדוד'));
  assert.deepEqual(services.photon, ['באר שבע']);
  assert.deepEqual(services.nominatim, ['באר שבע', 'אשדוד']);
  // Once it has rested, Photon is asked first again.
  clock.now += MIN;
  services.photonUp = true;
  assert.ok(await osm.geocode('אשקלון'));
  assert.deepEqual(services.photon, ['באר שבע', 'אשקלון']);
  assert.equal(services.nominatim.length, 2);
});

test('geocode: Nominatim is asked at most once a second, so two points looked up together take turns', async () => {
  reset({ photonUp: false });
  const asked = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url) => {
    if (String(url).includes('nominatim')) asked.push(performance.now());
    return realFetch(url);
  };
  try {
    const found = await Promise.all([osm.geocode('רחובות'), osm.geocode('נס ציונה')]);
    assert.ok(found.every(Boolean));
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(asked.length, 2);
  assert.ok(asked[1] - asked[0] >= 1000, `${Math.round(asked[1] - asked[0])} ms apart`);
});

test('geocode: not found is null, and Nominatim is not asked when Photon answered', async () => {
  reset();
  assert.equal(await osm.geocode('מקום שלא קיים 1'), null);
  assert.equal(services.nominatim.length, 0);
  // Photon down, and Nominatim doesn't know it either: null too.
  reset({ photonUp: false });
  assert.equal(await osm.geocode('מקום שלא קיים 2'), null);
  assert.equal(services.nominatim.length, 1);
});

test('geocode: both services down → an error that says so, in words for the user', async () => {
  reset({ photonUp: false, nominatimUp: false });
  await assert.rejects(osm.geocode('נתניה'), (err) => {
    assert.match(err.userMessage, /שירות החיפוש החינמי לא זמין כרגע/);
    return true;
  });
});

test('suggest: a picked suggestion is remembered by the text it puts in the field', async () => {
  reset();
  const [first] = await osm.suggest('רמת גן');
  assert.equal(first.value, 'רמת גן');
  await first.resolve();
  services.photonUp = false;
  // Typed later, with Photon down: found without any request.
  assert.deepEqual(await osm.geocode('רמת גן'), { label: 'רמת גן', lat: 32.08, lng: 34.78, source: 'osm' });
  assert.equal(services.nominatim.length, 0);
});

test('suggest: Photon down → the remembered addresses that match, else the error', async () => {
  reset();
  rememberPlace('קריית אונו', { lat: 32.06, lng: 34.86 });
  rememberPlace('קריית גת', { lat: 31.61, lng: 34.77 });
  services.photonUp = false;
  const suggestions = await osm.suggest('קריי');
  assert.deepEqual(suggestions.map((s) => [s.title, s.value]), [
    ['קריית גת', 'קריית גת'],
    ['קריית אונו', 'קריית אונו'],
  ]);
  assert.deepEqual(await suggestions[1].resolve(), { label: 'קריית אונו', lat: 32.06, lng: 34.86, source: 'osm' });
  // Nominatim is never asked while typing (its policy forbids autocomplete).
  await assert.rejects(osm.suggest('חדרה'));
  assert.equal(services.nominatim.length, 0);
});

test('known places: the text as typed, newest first, kept a month, the oldest dropped past 50', () => {
  reset();
  assert.equal(normalizeText('  ת״א   יפו '), 'ת"א יפו');
  rememberPlace('ת"א יפו', { lat: 32.05, lng: 34.75 });
  assert.deepEqual(recallPlace('ת״א  יפו'), { lat: 32.05, lng: 34.75 });
  assert.equal(recallPlace(''), null);
  rememberPlace('', { lat: 1, lng: 1 });
  rememberPlace('בלי מקום', { lat: NaN, lng: 1 });
  assert.equal(recallPlace('בלי מקום'), null);
  // The same text again replaces it.
  rememberPlace('ת"א יפו', { lat: 32.06, lng: 34.76 });
  assert.deepEqual(recallMatching('יפו'), [{ label: 'ת"א יפו', lat: 32.06, lng: 34.76 }]);
  // A month on, it's gone.
  clock.now += 31 * 24 * 60 * MIN;
  assert.equal(recallPlace('ת"א יפו'), null);
  for (let i = 0; i < 55; i++) rememberPlace(`רחוב ${i}`, { lat: 32, lng: 34.8 });
  assert.equal(recallPlace('רחוב 0'), null);
  assert.ok(recallPlace('רחוב 54'));
  assert.equal(recallMatching('רחוב', 100).length, 50);
  // Storage that is broken or off: nothing kept, nothing thrown.
  store.set('inthemiddle.places', '{not json');
  assert.equal(recallPlace('רחוב 54'), null);
});
