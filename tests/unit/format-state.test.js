import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatDuration, formatDistance } from '../../site/js/core/format.js';
import { encodeState, decodeState, EXTRA_KEYS, toIsraelTime, israelTimeToDate } from '../../site/js/core/state.js';
import { MAX_POINTS } from '../../site/js/core/group.js';

test('formatDuration in Hebrew', () => {
  assert.equal(formatDuration(0), '1 דק׳');
  assert.equal(formatDuration(35 * 60), '35 דק׳');
  assert.equal(formatDuration(60 * 60), 'שעה');
  assert.equal(formatDuration(65 * 60), 'שעה ו-5 דק׳');
  assert.equal(formatDuration(130 * 60), 'שעתיים ו-10 דק׳');
  assert.equal(formatDuration(180 * 60), '3 שעות');
  assert.equal(formatDuration(59.6 * 60), 'שעה');
  assert.equal(formatDuration(NaN), '—');
  assert.equal(formatDuration(-1), '—');
});

test('formatDistance in Hebrew', () => {
  assert.equal(formatDistance(847), '850 מ׳');
  assert.equal(formatDistance(994), '990 מ׳');
  assert.equal(formatDistance(997), '1 ק״מ'); // not "1000 מ׳"
  assert.equal(formatDistance(1234), '1.2 ק״מ');
  assert.equal(formatDistance(37400), '37 ק״מ');
  assert.equal(formatDistance(undefined), '—');
});

test('state round-trips through the query string', () => {
  const state = {
    a: { label: 'חיפה', lat: 32.794, lng: 34.9896 },
    b: { label: 'תל אביב-יפו', lat: 32.0853, lng: 34.7818 },
    modeA: 'car',
    modeB: 'transit',
    categories: ['cafe', 'park'],
    departure: '2026-10-21T18:30',
    badDeparture: false,
    greenLine: true,
    shabbat: true,
    priority: 'equal',
    provider: null,
    extra: [],
    place: null,
    snapshot: null,
  };
  const decoded = decodeState(encodeState(state));
  assert.deepEqual(decoded, state);
  assert.match(encodeState(state), /(^|&)g=1(&|$)/);
  assert.doesNotMatch(encodeState({ ...state, greenLine: false }), /(^|&)g=/);
  // The usual priority stays out of links.
  assert.match(encodeState(state), /(^|&)f=equal(&|$)/);
  assert.doesNotMatch(encodeState({ ...state, priority: 'balanced' }), /(^|&)f=/);
  assert.equal(decodeState(encodeState({ ...state, priority: 'gap' })).priority, 'gap');
  // Links made with the option's first name still open it.
  assert.equal(decodeState('f=short').priority, 'gap');
});

test('the departure is Israel time, whatever zone the device is set to', () => {
  const zone = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    // Winter (+02:00) and summer (+03:00) time.
    assert.equal(israelTimeToDate('2026-11-27T15:00').toISOString(), '2026-11-27T13:00:00.000Z');
    assert.equal(israelTimeToDate('2026-07-03T15:00').toISOString(), '2026-07-03T12:00:00.000Z');
    assert.equal(toIsraelTime(new Date('2026-11-27T13:00:00Z')), '2026-11-27T15:00');
    // Already the next day in Israel, still the evening before in New York.
    assert.equal(toIsraelTime(new Date('2026-07-03T21:30:00Z')), '2026-07-04T00:30');
    // Around the clock changes (27 March and 25 October 2026).
    assert.equal(israelTimeToDate('2026-03-27T01:30').toISOString(), '2026-03-26T23:30:00.000Z');
    assert.equal(israelTimeToDate('2026-03-27T03:30').toISOString(), '2026-03-27T00:30:00.000Z');
    assert.equal(israelTimeToDate('2026-10-25T03:00').toISOString(), '2026-10-25T01:00:00.000Z');
    for (const value of ['2026-01-01T00:00', '2026-03-27T03:00', '2026-10-24T23:59', '2026-12-31T23:45']) {
      assert.equal(toIsraelTime(israelTimeToDate(value)), value);
    }
    assert.ok(Number.isNaN(israelTimeToDate('tomorrow').getTime()));
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});

test('decodeState drops malformed values', () => {
  const d = decodeState('a=%D7%97&all=999,1&am=plane&b=&c=cafe,,bogus&t=tomorrow&g=yes&f=fast&p=bing', {
    knownCategories: ['cafe', 'park'],
  });
  assert.deepEqual(d, {
    a: { label: 'ח' },
    b: null,
    modeA: 'car',
    modeB: 'car',
    categories: ['cafe'],
    departure: null,
    badDeparture: true,
    greenLine: false,
    shabbat: false,
    priority: 'balanced',
    provider: null,
    extra: [],
    place: null,
    snapshot: null,
  });
});

test('more starting points travel in the link after א and ב, in order', () => {
  const state = {
    a: { label: 'חיפה', lat: 32.794, lng: 34.9896 },
    b: { label: 'תל אביב-יפו', lat: 32.0853, lng: 34.7818 },
    modeA: 'car',
    modeB: 'car',
    categories: ['cafe'],
    extra: [
      { label: 'באר שבע', lat: 31.2518, lng: 34.7913, mode: 'transit' },
      { label: 'ירושלים' },
    ],
  };
  const qs = encodeState(state);
  const params = new URLSearchParams(qs);
  assert.equal(params.get('p3'), 'באר שבע');
  assert.equal(params.get('p3ll'), '31.25180,34.79130');
  assert.equal(params.get('p3m'), 'transit');
  assert.equal(params.get('p4'), 'ירושלים');
  assert.equal(params.get('p4m'), null); // driving is the default
  assert.equal(params.get('c'), 'cafe'); // the kinds of places keep their key
  assert.deepEqual(decodeState(qs).extra, [
    { label: 'באר שבע', lat: 31.2518, lng: 34.7913, mode: 'transit' },
    { label: 'ירושלים', mode: 'car' },
  ]);
  // A pair's link has no extra points, and old links decode with none.
  assert.doesNotMatch(encodeState({ ...state, extra: [] }), /p3/);
  assert.deepEqual(decodeState('a=x&b=y').extra, []);
});

test('extra starting points: gaps close up, empty and malformed parts are dropped, at most three', () => {
  const d = decodeState('a=x&b=y&p4=%D7%92&p4ll=32,&p4m=plane&p5=%20&p3=');
  assert.deepEqual(d.extra, [{ label: 'ג', mode: 'car' }]);
  const many = Array.from({ length: 5 }, (_, i) => ({ label: `נקודה ${i}` }));
  const back = decodeState(encodeState({ a: { label: 'x' }, b: { label: 'y' }, extra: many })).extra;
  assert.deepEqual(back.map((p) => p.label), ['נקודה 0', 'נקודה 1', 'נקודה 2']);
  // א, ב and the extra keys add up to the most points a search takes.
  assert.equal(2 + EXTRA_KEYS.length, MAX_POINTS);
});

test('decodeState drops coordinates with an empty part instead of reading it as 0', () => {
  assert.deepEqual(decodeState('a=x&all=,').a, { label: 'x' });
  assert.deepEqual(decodeState('a=x&all=32.1,').a, { label: 'x' });
  assert.deepEqual(decodeState('a=x&all=,34.8').a, { label: 'x' });
  assert.deepEqual(decodeState('a=x&all=32.1, 34.8').a, { label: 'x', lat: 32.1, lng: 34.8 });
  assert.deepEqual(decodeState('a=x&all=0,0').a, { label: 'x', lat: 0, lng: 0 });
});

test('a shared place link carries the place it opens on', () => {
  const search = { a: { label: 'חיפה' }, b: { label: 'תל אביב' }, modeA: 'car', modeB: 'car', categories: ['cafe'] };
  // Google's place ids and the app's OpenStreetMap ones.
  for (const id of ['ChIJN1t_tDeuEmsRUsoyG83frY4', 'osm-node-123456', 'osm-way-42']) {
    const qs = encodeState({ ...search, place: id });
    assert.equal(new URLSearchParams(qs).get('pl'), id);
    assert.equal(decodeState(qs).place, id);
  }
  // A search link has none.
  assert.doesNotMatch(encodeState(search), /(^|&)pl=/);
  assert.equal(decodeState('a=x&b=y').place, null);
  // Anything that isn't a place id is dropped, on the way in and out.
  for (const bad of ['', '<script>', 'a b', 'x'.repeat(301), '../x']) {
    assert.equal(decodeState(`a=x&b=y&pl=${encodeURIComponent(bad)}`).place, null, bad);
    assert.doesNotMatch(encodeState({ ...search, place: bad }), /(^|&)pl=/);
  }
});

test('a link to stored results carries their id, next to the search it falls back to', () => {
  const search = { a: { label: 'חיפה' }, b: { label: 'תל אביב' }, modeA: 'car', modeB: 'car', categories: ['cafe'], shabbat: true };
  const qs = encodeState({ ...search, snapshot: 'Ab3_-xYz0123', place: 'osm-node-1' });
  const params = new URLSearchParams(qs);
  assert.equal(params.get('r'), 'Ab3_-xYz0123');
  assert.equal(params.get('s'), '1'); // the Shabbat filter keeps its key
  assert.equal(params.get('a'), 'חיפה');
  const back = decodeState(qs);
  assert.equal(back.snapshot, 'Ab3_-xYz0123');
  assert.equal(back.shabbat, true);
  for (const bad of ['short', 'Ab3_-xYz01234', 'Ab3_-xYz012!']) {
    assert.equal(decodeState(`a=x&b=y&r=${encodeURIComponent(bad)}`).snapshot, null, bad);
    assert.doesNotMatch(encodeState({ ...search, snapshot: bad }), /(^|&)r=/);
  }
});

test('encodeState omits empty parts', () => {
  assert.equal(
    encodeState({ a: null, b: { label: 'x' }, modeA: 'car', modeB: 'car', categories: [], departure: null }),
    'b=x',
  );
});

test('guessAreaName picks the most common town among the top places', async () => {
  // results.js touches `document` only inside render functions, so it imports fine in Node.
  const { guessAreaName } = await import('../../site/js/ui/results.js');
  const p = (address) => ({ address });
  assert.equal(guessAreaName([p('הרצל 5, חדרה'), p('הנשיא 2, חדרה'), p('הים 1, קיסריה')]), 'חדרה');
  assert.equal(guessAreaName([p('הרצל 5, חדרה'), p('הים 1, קיסריה')]), null);
  assert.equal(guessAreaName([p('חדרה'), p('חדרה'), p(undefined)]), null);
  assert.equal(guessAreaName([p('כביש 4, 3800000'), p('כביש 2, 3800000')]), null);
  assert.equal(guessAreaName([]), null);
});

test('renderSummary says one place in the singular', async () => {
  const { renderSummary } = await import('../../site/js/ui/results.js');
  // Just enough of a container for a summary with no area and no time (plain text only).
  const container = {
    parts: [],
    replaceChildren() {
      this.parts.length = 0;
    },
    append(...xs) {
      this.parts.push(...xs.map(String));
    },
  };
  const midpoint = { lat: 32.44, lng: 34.88 };
  const place = (id) => ({ id, name: `מקום ${id}`, category: 'cafe', ...midpoint });
  renderSummary(container, { midpoint, places: [place('1')], priority: 'balanced', balance: null });
  assert.equal(container.parts.join(''), 'מצאנו מקום אחד.');
  renderSummary(container, { midpoint, places: [place('1'), place('2')], priority: 'balanced', balance: null });
  assert.match(container.parts.join(''), /^מצאנו 2 מקומות, מסודרים/);
  renderSummary(container, { places: [], priority: 'balanced', balance: null });
  assert.equal(container.parts.join(''), '');
});

test('a departure in an absurd year is dropped, and never throws', () => {
  for (const t of ['9999-12-31T23:59', '0202-05-01T10:00', '0999-01-01T00:00', '0001-01-01T00:00', '1999-12-31T23:59', '2100-01-01T00:00']) {
    assert.equal(decodeState(`a=x&b=y&t=${t}`).departure, null, t);
    assert.doesNotThrow(() => israelTimeToDate(t), t);
  }
  assert.ok(Number.isNaN(israelTimeToDate('9999-12-31T23:59').getTime()));
  assert.equal(decodeState('a=x&b=y&t=2027-05-01T10:00').departure, '2027-05-01T10:00');
});

test('a departure on a date that does not exist is dropped, not moved to another day', () => {
  for (const t of ['2027-02-30T10:00', '2027-02-29T10:00', '2027-04-31T10:00', '2027-13-01T10:00', '2027-00-10T10:00', '2027-05-00T10:00', '2027-05-01T24:00', '2027-05-01T10:60']) {
    const d = decodeState(`a=x&b=y&t=${t}`);
    assert.equal(d.departure, null, t);
    assert.equal(d.badDeparture, true, t);
    assert.ok(Number.isNaN(israelTimeToDate(t).getTime()), t);
  }
  // Real ones: a leap day, a year's edges, and the hour that the clock change skips (it means an hour later).
  for (const t of ['2028-02-29T10:00', '2027-01-01T00:00', '2027-12-31T23:59', '2027-03-26T02:30']) {
    const d = decodeState(`a=x&b=y&t=${t}`);
    assert.equal(d.departure, t);
    assert.equal(d.badDeparture, false, t);
  }
  assert.equal(toIsraelTime(israelTimeToDate('2027-03-26T02:30')), '2027-03-26T03:30');
  assert.equal(decodeState('a=x&b=y').badDeparture, false);
});
