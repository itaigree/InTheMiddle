import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findGroupMiddle, cutOffSides, enclosingCircle, ringAround, fairestPoint, MAX_POINTS } from '../../site/js/core/group.js';
import { haversine, offsetMeters, metersFrom, farthestPair } from '../../site/js/core/geo.js';
import { rerankPlaces } from '../../site/js/core/ranking.js';
import { prepare, beyondGreenLine } from '../../site/js/core/green-line.js';
import { ProviderUnavailableError, ProviderRequestError } from '../../site/js/providers/errors.js';

const CENTRE = { lat: 32.4, lng: 35.0 };
/** Three people 30 km from CENTRE, evenly around it. */
const TRIANGLE = ringAround(CENTRE, 30000, 3).map((p, i) => ({ label: `נקודה ${i + 1}`, ...p }));
const TLV = { label: 'תל אביב', lat: 32.0853, lng: 34.7818 };
const RAMAT_GAN = { label: 'רמת גן', lat: 32.0823, lng: 34.8106 };
const JERUSALEM = { label: 'ירושלים', lat: 31.7784, lng: 35.2066 };
const YERUHAM = { label: 'ירוחם', lat: 30.9876, lng: 34.9295 };
const KIRYAT_GAT = { label: 'קריית גת', lat: 31.61, lng: 34.7642 };
/** Jerusalem and Yeruham are farthest apart; Kiryat Gat is nearer their middle than they are. */
const PAIR_AND_ONE = [JERUSALEM, YERUHAM, KIRYAT_GAT];
const BEER_SHEVA = { label: 'באר שבע', lat: 31.2518, lng: 34.7913 };
const HAIFA = { label: 'חיפה', lat: 32.794, lng: 34.9896 };

const key = (p) => `${p.lat},${p.lng}`;

/**
 * Travel time is straight-line distance over a speed (m/s, per starting point),
 * and places sit on a grid around whatever center is searched.
 */
function fakeProvider({
  speeds = new Map(), // key(point) -> m/s; default 20
  transitSpeed = null, // m/s for transit (default: the side's speed)
  transit = true,
  transitWorks = true,
  transitThrows = null, // 'always', or a number: transit calls from this one on throw
  unreachableFrom = null, // a point nobody can drive from
  placesPerCategory = 5,
  maxCandidates,
  failPlaces = false,
  road = 'timed', // 'untimed' (a route without times along it), 'none', or 'down'
} = {}) {
  const calls = { route: 0, travelTimes: [], searchPlaces: [] };
  let transitCalls = 0;
  return {
    id: 'fake',
    supportsTransit: transit,
    maxCandidates,
    calls,
    async route(a, b) {
      calls.route++;
      if (road === 'down') throw new ProviderRequestError('route server down');
      if (road === 'none') return null;
      const meters = haversine(a, b);
      const middle = { lat: (a.lat + b.lat) / 2, lng: (a.lng + b.lng) / 2 };
      return { path: [a, middle, b], ...(road === 'timed' && { timeline: [0, meters / 40, meters / 20] }), distanceMeters: meters, durationSec: meters / 20 };
    },
    async travelTimes(origins, destinations, mode) {
      calls.travelTimes.push({ origins: origins.length, destinations: destinations.length, mode });
      if (mode === 'transit') {
        transitCalls++;
        if (transitThrows === 'always' || (typeof transitThrows === 'number' && transitCalls >= transitThrows)) {
          throw new ProviderRequestError('transit server down');
        }
      }
      return origins.map((o) =>
        destinations.map((d) => {
          if (mode === 'transit' && !transitWorks) return null;
          if (unreachableFrom && key(o) === key(unreachableFrom)) return null;
          const speed = mode === 'transit' && transitSpeed ? transitSpeed : speeds.get(key(o)) || 20;
          return haversine(o, d) / speed;
        }),
      );
    },
    async searchPlaces(center, radius, categories, { keep } = {}) {
      calls.searchPlaces.push({ center, radius, categories, keep });
      if (failPlaces) throw new ProviderUnavailableError('quota', { reason: 'quota' });
      const out = [];
      for (const category of categories) {
        for (let i = 0; i < placesPerCategory; i++) {
          out.push({
            id: `${category}-${i}`,
            name: `${category} ${i}`,
            category,
            lat: center.lat + (i - 2) * 0.01,
            lng: center.lng + (i % 2 ? 0.01 : -0.01),
            source: 'fake',
          });
        }
      }
      return out;
    },
  };
}

const baseQuery = { points: TRIANGLE, categories: ['cafe', 'park'], departure: null };

/** A square of the "beyond the Green Line" kind, `half` meters each way from `center`. */
function squareAround(center, half) {
  const sw = offsetMeters(center, -half, -half);
  const ne = offsetMeters(center, half, half);
  return prepare([
    [
      [
        [sw.lng, sw.lat],
        [ne.lng, sw.lat],
        [ne.lng, ne.lat],
        [sw.lng, ne.lat],
        [sw.lng, sw.lat],
      ],
    ],
  ]);
}

// ---------------------------------------------------------------- geometry

test('offsetMeters and metersFrom undo each other', () => {
  const p = offsetMeters(CENTRE, 12345, -6789);
  const back = metersFrom(CENTRE, p);
  assert.ok(Math.abs(back.east - 12345) < 1e-6);
  assert.ok(Math.abs(back.north + 6789) < 1e-6);
  assert.ok(Math.abs(haversine(CENTRE, p) - Math.hypot(12345, 6789)) < 30);
});

test('ringAround spreads points evenly at the radius', () => {
  const ring = ringAround(CENTRE, 10000, 6);
  assert.equal(ring.length, 6);
  for (const p of ring) assert.ok(Math.abs(haversine(CENTRE, p) - 10000) < 30);
  // The first point is due north.
  assert.ok(ring[0].lat > CENTRE.lat && Math.abs(ring[0].lng - CENTRE.lng) < 1e-9);
});

test('enclosingCircle: two points give the circle across them', () => {
  const { center, radius } = enclosingCircle([TLV, BEER_SHEVA]);
  assert.ok(Math.abs(haversine(center, TLV) - haversine(center, BEER_SHEVA)) < 50);
  assert.ok(Math.abs(radius - haversine(TLV, BEER_SHEVA) / 2) < 100);
});

test('enclosingCircle: three points around a centre give that centre', () => {
  const { center, radius } = enclosingCircle(TRIANGLE);
  assert.ok(haversine(center, CENTRE) < 100, `${haversine(center, CENTRE)} m off`);
  assert.ok(Math.abs(radius - 30000) < 100);
});

test('enclosingCircle: a point inside the widest pair does not move the circle', () => {
  // Tel Aviv and Ramat Gan are close together; the circle spans them to Be'er Sheva.
  const { center, radius } = enclosingCircle([TLV, RAMAT_GAN, BEER_SHEVA]);
  for (const p of [TLV, RAMAT_GAN, BEER_SHEVA]) assert.ok(haversine(center, p) <= radius + 50);
  // The middle of the circle is about halfway down, not a third of the way like the average point.
  const half = haversine(TLV, BEER_SHEVA) / 2;
  assert.ok(Math.abs(haversine(center, BEER_SHEVA) - half) < 2000);
});

test('enclosingCircle: everyone in one place is a circle of no size there', () => {
  const { center, radius } = enclosingCircle([TLV, TLV, TLV]);
  assert.ok(haversine(center, TLV) < 1);
  assert.ok(radius < 1);
});

test('fairestPoint picks the fairest point everyone can reach', () => {
  const rows = [
    [600, 1200, 900, 300],
    [600, 1200, 900, null],
    [2400, 1200, 900, 300],
  ];
  // Point 0 has a big gap, point 3 is out of reach for side 2: 1 and 2 are even, 2 is shorter.
  assert.equal(fairestPoint(rows, 4), 2);
  assert.equal(fairestPoint([[null], [600]], 1), -1);
});

test('fairestPoint never picks a point where everyone travels longer', () => {
  // Point 1 has the smaller gap, but all three trips there are longer than at point 0.
  const rows = [
    [72 * 60, 77 * 60],
    [10 * 60, 41 * 60],
    [72 * 60, 80 * 60],
  ];
  assert.equal(fairestPoint(rows, 2), 0);
  // The same longest trip: the one where the others travel less wins.
  assert.equal(fairestPoint([[600, 600], [600, 300]], 2), 1);
});

// ------------------------------------------------------------- the search

test('people around a point meet at that point, and places carry everyone\'s times', async () => {
  const provider = fakeProvider();
  const steps = [];
  const result = await findGroupMiddle(baseQuery, provider, { onProgress: (s) => steps.push(s) });
  assert.deepEqual(steps, ['balance', 'places', 'times']);
  assert.equal(result.group, true);
  assert.equal(result.route, null);
  assert.ok(result.balance.reliable);
  assert.ok(haversine(result.midpoint, CENTRE) < 100, `${haversine(result.midpoint, CENTRE)} m off`);
  assert.ok(Math.abs(result.balance.time - 30000 / 20) < 5);
  assert.equal(result.places.length, 10);
  for (const p of result.places) {
    assert.equal(p.times.length, 3);
    assert.deepEqual(p.pair, farthestPair(TRIANGLE));
    assert.equal(p.diff, Math.max(...p.times) - Math.min(p.times[p.pair[0]], p.times[p.pair[1]]));
  }
  for (let i = 1; i < result.places.length; i++) assert.ok(result.places[i - 1].score <= result.places[i].score);
  assert.deepEqual(result.modes, ['car', 'car', 'car']);
});

test('a pair close together and one far away meet about halfway, not at the average point', async () => {
  const result = await findGroupMiddle({ ...baseQuery, points: [TLV, RAMAT_GAN, BEER_SHEVA] }, fakeProvider());
  const toTlv = haversine(result.midpoint, TLV);
  const toBeerSheva = haversine(result.midpoint, BEER_SHEVA);
  assert.ok(Math.abs(toTlv - toBeerSheva) < 0.1 * (toTlv + toBeerSheva), `${toTlv} vs ${toBeerSheva}`);
});

test('one person between the others: the middle does not move to where everyone travels further', async () => {
  // Tel Aviv between Haifa and Be'er Sheva: away from the circle's centre, Tel Aviv's
  // trip grows faster than the others', which a "smaller gap" measure would reward.
  // (With no road between those two, so the area is searched.)
  const points = [HAIFA, TLV, BEER_SHEVA];
  const result = await findGroupMiddle({ ...baseQuery, points }, fakeProvider({ road: 'none' }));
  const { center } = enclosingCircle(points);
  const toMiddle = points.map((p) => haversine(p, result.midpoint));
  const toCentre = points.map((p) => haversine(p, center));
  assert.ok(!toMiddle.every((d, i) => d > toCentre[i]), `${toMiddle} vs ${toCentre}`);
  // The centre was timed too: the longest trip is no longer than there.
  assert.ok(Math.max(...toMiddle) <= Math.max(...toCentre) + 1, `${Math.max(...toMiddle)} vs ${Math.max(...toCentre)}`);
});

test('a slower side pulls the middle toward it', async () => {
  const slow = TRIANGLE[0];
  const result = await findGroupMiddle(baseQuery, fakeProvider({ speeds: new Map([[key(slow), 10]]) }));
  // Half the speed: the trips even out about 11.5 km from the centre toward the slow side.
  const toSlow = haversine(result.midpoint, slow);
  assert.ok(toSlow < 22000, `${toSlow} m from the slow side`);
  for (const other of TRIANGLE.slice(1)) assert.ok(toSlow < haversine(result.midpoint, other) - 10000);
  // At the plain centre the slow side would take 25 minutes longer; here, minutes at most.
  const times = TRIANGLE.map((p, i) => haversine(p, result.midpoint) / (i === 0 ? 10 : 20));
  assert.ok(Math.max(...times) - Math.min(...times) < 300);
});

test('three about as far apart: two of them\'s middle leaves the third further, so the area is searched', async () => {
  const provider = fakeProvider();
  await findGroupMiddle(baseQuery, provider);
  assert.equal(provider.calls.route, 1);
  // One travel-time request per stage, all sides together.
  assert.deepEqual(
    provider.calls.travelTimes.map((c) => [c.origins, c.destinations, c.mode]),
    [
      [1, 1, 'car'], // the third to the middle of the other two (their times are the road's): longer
      [3, 7, 'car'], // the centre and the first ring
      [3, 6, 'car'], // the tighter ring
      [3, 10, 'car'], // the places
    ],
  );
});

test('farthestPair picks the two farthest apart', () => {
  assert.deepEqual(farthestPair([KIRYAT_GAT, JERUSALEM, TLV, YERUHAM]), [2, 3]);
  assert.deepEqual(farthestPair([KIRYAT_GAT, JERUSALEM, YERUHAM]), [1, 2]);
  assert.deepEqual(farthestPair([TLV, RAMAT_GAN, BEER_SHEVA]), [0, 2]);
  assert.deepEqual(farthestPair([TLV, TLV]), [0, 1]);
});

test('the two farthest apart meet halfway in time, and someone nearer just travels less', async () => {
  for (const road of ['timed', 'untimed']) {
    const provider = fakeProvider({ road });
    const result = await findGroupMiddle({ ...baseQuery, points: PAIR_AND_ONE }, provider);
    const [toJerusalem, toYeruham, toKiryatGat] = PAIR_AND_ONE.map((p) => haversine(result.midpoint, p));
    assert.ok(Math.abs(toJerusalem - toYeruham) < 0.03 * toJerusalem, `${toJerusalem} vs ${toYeruham}`);
    assert.ok(toKiryatGat < toJerusalem);
    assert.ok(result.balance.reliable);
    assert.ok(Math.abs(result.balance.time - toJerusalem / 20) < 30);
    assert.equal(provider.calls.route, 1);
    // No search of the area: to that middle, then to the places. Those two's times along
    // the road come with it; without them, they are timed to 8 points on it, and to the middle.
    assert.deepEqual(
      provider.calls.travelTimes.map((c) => [c.origins, c.destinations]),
      road === 'timed' ? [[1, 1], [3, 10]] : [[2, 8], [3, 1], [3, 10]],
    );
    const [j, y, k] = result.places[0].times;
    assert.ok(Math.abs(j - y) < 10 * 60, `${j} vs ${y}`);
    assert.ok(k < Math.min(j, y));
  }
});

test('the farthest two\'s middle isn\'t the group\'s when they don\'t travel about the same to it', async () => {
  // The middle of their road is well beyond the line, and the last point inside it is
  // much nearer one of them.
  const middle = { lat: (JERUSALEM.lat + YERUHAM.lat) / 2, lng: (JERUSALEM.lng + YERUHAM.lng) / 2 };
  const avoidAreas = squareAround(middle, 12000);
  const provider = fakeProvider();
  const result = await findGroupMiddle({ ...baseQuery, points: PAIR_AND_ONE, avoidAreas }, provider);
  // Points in the area were timed (those inside the line) before the 10 places.
  assert.ok(provider.calls.travelTimes.length > 2, JSON.stringify(provider.calls.travelTimes));
  assert.ok(!beyondGreenLine(avoidAreas, result.midpoint));
  const [toJerusalem, toYeruham] = PAIR_AND_ONE.map((p) => haversine(result.midpoint, p) / 20);
  assert.ok(Math.abs(toJerusalem - toYeruham) < 8 * 60, `${toJerusalem} vs ${toYeruham}`);
});

test('a divided road: the time to its middle is the road\'s, not that of turning back at the next interchange', async () => {
  // Yeruham's couple comes from the other side: by the table, 9 more minutes to that very point.
  const points = [...PAIR_AND_ONE, { ...YERUHAM }];
  const base = fakeProvider();
  const provider = {
    ...base,
    async travelTimes(origins, destinations, mode) {
      const rows = await base.travelTimes(origins, destinations, mode);
      return rows.map((row, k) => row.map((t) => (destinations.length === 1 && key(origins[k]) === key(YERUHAM) ? t + 540 : t)));
    },
  };
  const result = await findGroupMiddle({ ...baseQuery, points }, provider);
  const plain = await findGroupMiddle({ ...baseQuery, points }, fakeProvider());
  assert.ok(metersApart(result, plain) < 1);
  assert.ok(Math.abs(result.balance.time - haversine(JERUSALEM, YERUHAM) / 40) < 5, `${result.balance.time}`);
  assert.ok(base.calls.travelTimes.every((c) => c.destinations !== 7));
});

test('no road between the farthest two, or no route server: the area is searched', async () => {
  for (const road of ['none', 'down']) {
    const provider = fakeProvider({ road });
    const result = await findGroupMiddle({ ...baseQuery, points: PAIR_AND_ONE }, provider);
    assert.deepEqual(provider.calls.travelTimes.map((c) => c.destinations), [7, 6, 10]);
    assert.ok(result.balance.reliable);
    assert.ok(result.places.length > 0);
  }
});

test('no transit today: whoever asked for it drives, and the middle is the one for drivers', async () => {
  const drivers = await findGroupMiddle({ ...baseQuery, points: PAIR_AND_ONE }, fakeProvider());
  for (const options of [{ transitWorks: false }, { transitThrows: 'always' }]) {
    for (const modes of [['car', 'car', 'transit'], ['transit', 'car', 'car'], ['transit', 'transit', 'transit']]) {
      const provider = fakeProvider(options);
      const result = await findGroupMiddle({ ...baseQuery, points: PAIR_AND_ONE, modes }, provider);
      assert.deepEqual(result.modes, ['car', 'car', 'car']);
      assert.deepEqual(result.notices, [options.transitThrows ? 'transit-error' : 'transit-no-service']);
      assert.ok(haversine(result.midpoint, drivers.midpoint) < 1, `${modes}: ${haversine(result.midpoint, drivers.midpoint).toFixed(0)} m off`);
      // Found out in the first ring at the latest: no second one.
      assert.ok(provider.calls.travelTimes.every((c) => c.destinations !== 6), `${modes}`);
    }
  }
});

test('one of the farthest two goes by transit, slower: the middle is nearer them, and may be where no bus stops', async () => {
  const base = fakeProvider({ transitSpeed: 12 });
  const provider = {
    ...base,
    // The bus reaches the 8 points along the road and the places, not the exact middle.
    async travelTimes(origins, destinations, mode) {
      const rows = await base.travelTimes(origins, destinations, mode);
      return mode === 'transit' && destinations.length === 1 ? rows.map(() => [null]) : rows;
    },
  };
  const result = await findGroupMiddle({ ...baseQuery, points: PAIR_AND_ONE, modes: ['transit', 'car', 'car'] }, provider);
  assert.deepEqual(result.modes, ['transit', 'car', 'car']);
  assert.ok(Math.abs(haversine(result.midpoint, JERUSALEM) / 12 - haversine(result.midpoint, YERUHAM) / 20) < 60);
  assert.ok(base.calls.travelTimes.every((c) => c.destinations !== 7));
});

test('two from one area and one far off: the places shown first are halfway, not nearer the one', async () => {
  const provider = fakeProvider();
  // Places all along the way, 5 km apart, whatever the radius.
  provider.searchPlaces = async (center) =>
    [-3, -2, -1, 0, 1, 2, 3].map((k) => ({ id: `p${k}`, name: `p${k}`, category: 'cafe', source: 'fake', lat: center.lat + k * 0.045 * 0.99, lng: center.lng }));
  const result = await findGroupMiddle({ ...baseQuery, points: [TLV, RAMAT_GAN, BEER_SHEVA], priority: 'equal' }, provider);
  assert.equal(result.places[0].id, 'p0');
  const nearBeerSheva = result.places.find((p) => p.id === 'p-3');
  assert.ok(nearBeerSheva.diff > 20 * 60, `${nearBeerSheva.diff}`);
});

test('a bus time to the middle was a guess, and no place is reached by bus: the middle for driving', async () => {
  const drivers = await findGroupMiddle({ ...baseQuery, points: PAIR_AND_ONE }, fakeProvider());
  const base = fakeProvider({ transitSpeed: 8 });
  const provider = {
    ...base,
    // The bus passes along the road, but stops neither at the middle nor at any place.
    async travelTimes(origins, destinations, mode) {
      const rows = await base.travelTimes(origins, destinations, mode);
      return mode === 'transit' && destinations.length !== 8 ? rows.map((row) => row.map(() => null)) : rows;
    },
  };
  const result = await findGroupMiddle({ ...baseQuery, points: PAIR_AND_ONE, modes: ['transit', 'car', 'car'] }, provider);
  assert.deepEqual(result.modes, ['car', 'car', 'car']);
  assert.deepEqual(result.notices, ['transit-no-service']);
  assert.ok(haversine(result.midpoint, drivers.midpoint) < 1, `${haversine(result.midpoint, drivers.midpoint).toFixed(0)} m off`);
  assert.ok(result.places.length > 0);
});

/** `provider`, with the rows of its nth and later transit requests changed by `change(row, destinations)`. */
function withTransit(provider, change, from = 1) {
  let asked = 0;
  return {
    ...provider,
    async travelTimes(origins, destinations, mode) {
      const rows = await provider.travelTimes(origins, destinations, mode);
      return mode === 'transit' && ++asked >= from ? rows.map((row) => change(row, destinations)) : rows;
    },
  };
}
const toNowhere = (row) => row.map(() => null);
const metersApart = (a, b) => haversine(a.midpoint, b.midpoint);

test('whoever turns out to drive, at whatever stage: the middle is the one drivers get', async () => {
  const byBus = ['transit', 'car', 'car'];
  for (const points of [PAIR_AND_ONE, TRIANGLE]) {
    const drivers = await findGroupMiddle({ ...baseQuery, points }, fakeProvider());
    for (const modes of [byBus, ['transit', 'transit', 'car'], ['car', 'car', 'transit']]) {
      for (const from of [1, 2, 3, 4, 5]) {
        const down = await findGroupMiddle({ ...baseQuery, points, modes }, fakeProvider({ transitSpeed: 10, transitThrows: from }));
        const drive = down.modes.every((m) => m === 'car');
        if (drive) {
          assert.deepEqual(down.notices, ['transit-error']);
          // (The places found around a middle that barely moved are kept, with it.)
          assert.ok(metersApart(down, drivers) < 20, `${modes} down from request ${from}: ${metersApart(down, drivers).toFixed(0)} m off`);
          assert.ok(Math.abs(down.balance.time - drivers.balance.time) < 1);
        } else assert.deepEqual(down.modes, modes);
        assert.ok(down.places.length > 0);
      }
    }
    // The bus gets to the middle, but to none of the places.
    const toPlaces = withTransit(fakeProvider({ transitSpeed: 10 }), (row, dests) => (dests[0].id ? toNowhere(row) : row));
    const stranded = await findGroupMiddle({ ...baseQuery, points, modes: byBus }, toPlaces);
    assert.deepEqual(stranded.modes, ['car', 'car', 'car']);
    assert.deepEqual(stranded.notices, ['transit-no-service']);
    assert.ok(metersApart(stranded, drivers) < 1, `${metersApart(stranded, drivers).toFixed(0)} m off`);
  }
});

test('a driver and a bus rider from the same town: the bus rider is the farther one, whoever is entered first', async () => {
  const search = (points, modes) => findGroupMiddle({ ...baseQuery, points, modes }, fakeProvider({ transitSpeed: 11 }));
  const near = { label: 'קצת דרומה', ...offsetMeters(TLV, 0, -200) };
  const carFirst = await search([TLV, TLV, BEER_SHEVA], ['car', 'transit', 'car']);
  const busFirst = await search([TLV, TLV, BEER_SHEVA], ['transit', 'car', 'car']);
  const busNearer = await search([TLV, near, BEER_SHEVA], ['car', 'transit', 'car']);
  assert.ok(metersApart(carFirst, busFirst) < 1);
  assert.ok(metersApart(carFirst, busNearer) < 500);
  // Halfway in time for the bus rider and the one from Be'er Sheva.
  assert.ok(Math.abs(haversine(TLV, carFirst.midpoint) / 11 - haversine(BEER_SHEVA, carFirst.midpoint) / 20) < 60);
  assert.deepEqual(carFirst.places[0].pair, [1, 2]);
  assert.deepEqual(busFirst.places[0].pair, [0, 2]);
  assert.equal(carFirst.places[0].diff, busFirst.places[0].diff);
});

test('farthestPair counts public transport as slower', () => {
  assert.deepEqual(farthestPair([TLV, TLV, BEER_SHEVA], ['car', 'transit', 'car']), [1, 2]);
  // 95 km by car, or 54 km by bus: the bus.
  assert.deepEqual(farthestPair([TLV, BEER_SHEVA, JERUSALEM], ['car', 'car', 'transit']), [1, 2]);
  assert.deepEqual(farthestPair([TLV, BEER_SHEVA, JERUSALEM]), [0, 1]);
});

test('no bus stop right at the middle, for someone who is near it: it stays the middle', async () => {
  const points = [HAIFA, BEER_SHEVA, TLV];
  const modes = ['car', 'car', 'transit'];
  const stops = await findGroupMiddle({ ...baseQuery, points, modes }, fakeProvider());
  const provider = withTransit(fakeProvider(), (row, dests) => row.map((t, j) => (haversine(dests[j], stops.midpoint) < 500 ? null : t)));
  const result = await findGroupMiddle({ ...baseQuery, points, modes }, provider);
  assert.ok(metersApart(result, stops) < 1);
  assert.deepEqual(result.modes, modes);
  assert.deepEqual(result.notices, []);
});

test('a bus that got somewhere already is still a bus, when it reaches nothing of the next ring', async () => {
  const points = TRIANGLE;
  const modes = ['transit', 'transit', 'transit'];
  // It gets to the centre and the places there; not to the first ring around it, nor the second.
  const provider = withTransit(fakeProvider({ road: 'down' }), (row, dests) => row.map((t, j) => (haversine(dests[j], CENTRE) > 4000 ? null : t)));
  const result = await findGroupMiddle({ ...baseQuery, points, modes }, provider);
  assert.deepEqual(result.modes, modes);
  assert.deepEqual(result.notices, []);
  assert.ok(haversine(result.midpoint, CENTRE) < 100);
  assert.ok(result.places.length > 0);
});

test('a time already known is never asked for again', async () => {
  // Places that stay where they are, on a grid around the area, whatever is searched.
  const grid = [];
  for (let lat = 31; lat < 33; lat += 0.05) for (let lng = 34.5; lng < 35.6; lng += 0.05) grid.push({ lat, lng });
  const cafes = grid.map((p, i) => ({ id: `cafe-${i}`, name: `cafe ${i}`, category: 'cafe', source: 'fake', ...p }));
  const noBusToPlaces = (row, dests) => (dests[0].id ? toNowhere(row) : row);
  for (const change of [{}, { transitWorks: false }, { transitThrows: 2 }, { transitThrows: 3 }, { road: 'untimed' }, { road: 'none', transitThrows: 2 }, { noBusToPlaces }]) {
    for (const points of [PAIR_AND_ONE, TRIANGLE]) {
      for (const modes of [['transit', 'car', 'car'], ['transit', 'transit', 'car']]) {
        const about = `${JSON.stringify(change)} ${modes}`;
        const fake = fakeProvider({ transitSpeed: 10, ...change });
        const base = change.noBusToPlaces ? withTransit(fake, noBusToPlaces) : fake;
        const asked = new Set();
        const provider = {
          ...base,
          searchPlaces: async (center, radius) => cafes.filter((p) => haversine(center, p) < radius),
          async travelTimes(origins, destinations, mode) {
            for (const o of origins) {
              for (const d of destinations) {
                const one = `${mode} ${key(o)} ${key(d)}`;
                assert.ok(!asked.has(one), `${about}: ${one}`);
                asked.add(one);
              }
            }
            return base.travelTimes(origins, destinations, mode);
          },
        };
        const result = await findGroupMiddle({ ...baseQuery, points, categories: ['cafe'], modes }, provider);
        assert.ok(result.places.length > 0, about);
      }
    }
  }
});

test('two from one address by bus, and it can\'t be had: both drive, and their road is asked for once', async () => {
  const points = [TLV, BEER_SHEVA, { ...TLV }];
  const modes = ['transit', 'car', 'transit'];
  const drivers = await findGroupMiddle({ ...baseQuery, points }, fakeProvider());
  const base = fakeProvider();
  let failed = false;
  const once = {
    ...base,
    async travelTimes(origins, destinations, mode) {
      if (mode === 'transit' && !failed) {
        failed = true;
        throw new ProviderRequestError('transit server down');
      }
      return base.travelTimes(origins, destinations, mode);
    },
  };
  for (const [provider, notice] of [[once, 'transit-error'], [fakeProvider({ transitWorks: false }), 'transit-no-service']]) {
    const result = await findGroupMiddle({ ...baseQuery, points, modes }, provider);
    assert.deepEqual(result.modes, ['car', 'car', 'car']);
    assert.deepEqual(result.notices, [notice]);
    assert.ok(metersApart(result, drivers) < 1);
    assert.equal(provider.calls.route, 1);
  }
  // Of a couple, one by bus and one by car: the same road, whichever of them is the farther.
  const shabbat = fakeProvider({ transitWorks: false });
  await findGroupMiddle({ ...baseQuery, points: [TLV, { ...TLV }, BEER_SHEVA], modes: ['car', 'transit', 'car'] }, shabbat);
  assert.equal(shabbat.calls.route, 1);
});

test('transit that fails outright is asked once: nobody waits for it again', async () => {
  // (The free server can take most of a minute to fail.)
  for (const from of [1, 2, 3]) {
    const provider = fakeProvider({ transitThrows: from });
    const result = await findGroupMiddle({ ...baseQuery, modes: ['transit', 'transit', 'transit'] }, provider);
    assert.deepEqual(result.modes, ['car', 'car', 'car']);
    assert.equal(provider.calls.travelTimes.filter((c) => c.mode === 'transit').length, from);
  }
});

test('everyone from one place meets there', async () => {
  const result = await findGroupMiddle({ ...baseQuery, points: [TLV, { ...TLV }, { ...TLV }] }, fakeProvider());
  assert.ok(haversine(result.midpoint, TLV) < 1);
  assert.equal(result.balance.time, 0);
  assert.ok(result.places.length > 0);
});

test('Green Line filter: the farthest two\'s middle is found along a road that goes around', async () => {
  // The straight road between them is beyond the line for 16 km; the one further west isn't.
  const middle = { lat: (JERUSALEM.lat + YERUHAM.lat) / 2, lng: (JERUSALEM.lng + YERUHAM.lng) / 2 };
  const areas = squareAround(middle, 8000);
  const west = offsetMeters(middle, -20000, 0);
  const base = fakeProvider();
  const provider = {
    ...base,
    async routes(a, b) {
      const legs = [haversine(a, west), haversine(west, b)];
      const around = { path: [a, west, b], timeline: [0, legs[0] / 20, (legs[0] + legs[1]) / 20], distanceMeters: legs[0] + legs[1], durationSec: (legs[0] + legs[1]) / 20 };
      return [await base.route(a, b), around];
    },
  };
  const result = await findGroupMiddle({ ...baseQuery, points: PAIR_AND_ONE, avoidAreas: areas }, provider);
  assert.ok(!beyondGreenLine(areas, result.midpoint));
  // Halfway along that road: on its first, longer part.
  const half = (haversine(JERUSALEM, west) + haversine(west, YERUHAM)) / 2;
  assert.ok(Math.abs(haversine(JERUSALEM, result.midpoint) - half) < 500);
  assert.ok(Math.abs(haversine(JERUSALEM, result.midpoint) + haversine(result.midpoint, west) - haversine(JERUSALEM, west)) < 100);
  assert.deepEqual(result.notices, ['green-line-places-only', 'bypass']);
});

test('mixed modes: one request per mode', async () => {
  const provider = fakeProvider();
  const result = await findGroupMiddle({ ...baseQuery, modes: ['car', 'transit', 'car'] }, provider);
  assert.deepEqual(result.modes, ['car', 'transit', 'car']);
  const first = provider.calls.travelTimes.filter((c) => c.destinations === 7);
  assert.deepEqual(first.map((c) => [c.mode, c.origins]).sort(), [
    ['car', 2],
    ['transit', 1],
  ]);
});

test('providers without transit make everyone drive, with a notice', async () => {
  const result = await findGroupMiddle({ ...baseQuery, modes: ['transit', 'car', 'transit'] }, fakeProvider({ transit: false }));
  assert.deepEqual(result.modes, ['car', 'car', 'car']);
  assert.ok(result.notices.includes('transit-unsupported'));
});

test('no transit service (e.g. Shabbat) switches that side to driving', async () => {
  const provider = fakeProvider({ transitWorks: false });
  const result = await findGroupMiddle({ ...baseQuery, modes: ['car', 'transit', 'car'] }, provider);
  assert.deepEqual(result.modes, ['car', 'car', 'car']);
  assert.ok(result.notices.includes('transit-no-service'));
  assert.ok(result.places.length > 0);
  assert.ok(haversine(result.midpoint, CENTRE) < 100);
});

test('a failing transit service makes that side drive, with its own notice', async () => {
  const result = await findGroupMiddle({ ...baseQuery, modes: ['transit', 'car', 'car'] }, fakeProvider({ transitThrows: 'always' }));
  assert.deepEqual(result.modes, ['car', 'car', 'car']);
  assert.ok(result.notices.includes('transit-error'));
  assert.ok(result.places.length > 0);
});

test('transit failing after the first ring re-times that side\'s earlier points by car', async () => {
  // A slow transit side: the first ring pulls the middle toward it. When transit
  // fails on the second ring, the first ring must be timed again by car, or the
  // middle would be chosen from transit times for some points and driving for others.
  const provider = fakeProvider({ road: 'down', transitThrows: 2, transitSpeed: 8 });
  const result = await findGroupMiddle({ ...baseQuery, modes: ['transit', 'car', 'car'] }, provider);
  assert.deepEqual(result.modes, ['car', 'car', 'car']);
  const carOnly = provider.calls.travelTimes.filter((c) => c.mode === 'car' && c.origins === 1);
  assert.deepEqual(
    carOnly.map((c) => c.destinations),
    [7], // the first ring again, for that side alone
  );
  // Everyone drives at the same speed, so the middle ends up near the centre again.
  assert.ok(haversine(result.midpoint, CENTRE) < 8000, `${haversine(result.midpoint, CENTRE)} m off`);
});

test('people starting from the same place are timed once, and each gets the times', async () => {
  // Google bills every origin, and a twin's row would only repeat the first one's.
  const provider = fakeProvider();
  const twin = { ...TRIANGLE[0], label: 'עוד מאותו מקום' };
  const result = await findGroupMiddle({ ...baseQuery, points: [...TRIANGLE, twin], modes: ['transit', 'car', 'car', 'transit'] }, provider);
  // (One driver's time to the road's middle comes with the road.)
  const drivers = (c) => (c.destinations === 1 ? 1 : 2);
  assert.ok(provider.calls.travelTimes.every((c) => c.origins === (c.mode === 'transit' ? 1 : drivers(c))), JSON.stringify(provider.calls.travelTimes));
  assert.ok(result.places.length > 0);
  for (const p of result.places) assert.equal(p.times[3], p.times[0]);
});

test('same place, transit giving out after the first ring: both re-timed by car, once', async () => {
  const provider = fakeProvider({ transitThrows: 2, transitSpeed: 8 });
  const twin = { ...TRIANGLE[0], label: 'עוד מאותו מקום' };
  const result = await findGroupMiddle({ ...baseQuery, points: [...TRIANGLE, twin], modes: ['transit', 'car', 'car', 'transit'] }, provider);
  assert.deepEqual(result.modes, ['car', 'car', 'car', 'car']);
  assert.ok(provider.calls.travelTimes.every((c) => c.origins <= 3), JSON.stringify(provider.calls.travelTimes));
  assert.ok(result.places.length > 0);
  for (const p of result.places) assert.equal(p.times[3], p.times[0]);
  assert.ok(haversine(result.midpoint, CENTRE) < 12000, `${haversine(result.midpoint, CENTRE)} m off`);
});

test('too few places widens the search step by step, with a notice', async () => {
  const provider = fakeProvider({ placesPerCategory: 1 });
  const result = await findGroupMiddle(baseQuery, provider);
  const radii = provider.calls.searchPlaces.map((c) => c.radius);
  assert.ok(radii.length > 1);
  for (let i = 1; i < radii.length; i++) assert.ok(radii[i] > radii[i - 1]);
  assert.ok(result.notices.includes('widened'));
  assert.equal(result.radius, radii[radii.length - 1]);
});

test('provider maxCandidates limits the places that get timed', async () => {
  const provider = fakeProvider({ maxCandidates: 4 });
  const result = await findGroupMiddle(baseQuery, provider);
  assert.equal(result.places.length, 4);
  assert.equal(provider.calls.travelTimes.at(-1).destinations, 4);
});

test('a place filter drops places before they are timed', async () => {
  const provider = fakeProvider();
  const placeFilter = (p) => p.category === 'park';
  const result = await findGroupMiddle({ ...baseQuery, placeFilter }, provider);
  assert.ok(result.places.every((p) => p.category === 'park'));
  assert.equal(provider.calls.travelTimes.at(-1).destinations, 5);
  // The provider gets it too, to filter before it keeps the best few of each category.
  assert.ok(provider.calls.searchPlaces.every((c) => c.keep === placeFilter));
});

test('nowhere everyone can reach: the plain centre, marked unreliable', async () => {
  const result = await findGroupMiddle(baseQuery, fakeProvider({ road: 'none', unreachableFrom: TRIANGLE[1] }));
  assert.equal(result.balance.reliable, false);
  assert.equal(result.balance.time, null);
  assert.ok(haversine(result.midpoint, CENTRE) < 100);
  assert.deepEqual(result.places, []);
});


test('someone cut off from everywhere the others reach: no place search is paid for', async () => {
  // No place could have that side's time, so widening step by step would only spend quota.
  const provider = fakeProvider({ road: 'none', unreachableFrom: TRIANGLE[1] });
  const result = await findGroupMiddle(baseQuery, provider);
  assert.deepEqual(result.places, []);
  assert.equal(result.balance.reliable, false);
  assert.equal(provider.calls.searchPlaces.length, 0);
  assert.deepEqual(provider.calls.travelTimes.map((c) => c.destinations), [7]);
  assert.ok(!result.notices.includes('widened'));
  // And who it is, for the page to say.
  assert.deepEqual(result.cutOff, [1]);
});

test('someone cut off, going by a bus that gets around where they are: found out once they drive', async () => {
  const island = TRIANGLE[1];
  const onIsland = (p) => haversine(p, island) < 21000;
  const base = fakeProvider({ road: 'none' });
  const provider = {
    ...base,
    async travelTimes(origins, destinations, mode) {
      const rows = await base.travelTimes(origins, destinations, mode);
      return rows.map((row, k) => row.map((t, j) => (onIsland(origins[k]) === onIsland(destinations[j]) ? t : null)));
    },
  };
  const result = await findGroupMiddle({ ...baseQuery, modes: ['car', 'transit', 'car'] }, provider);
  assert.deepEqual(result.cutOff, [1]);
  assert.deepEqual(result.places, []);
  assert.deepEqual(result.modes, ['car', 'car', 'car']);
  assert.deepEqual(result.notices, ['transit-no-service']);
});

test('cutOffSides: who has no road to the rest', () => {
  const no = null;
  const car = ['car', 'car', 'car'];
  // Reaches nothing the others do.
  assert.deepEqual(cutOffSides([[600, 700], [no, no], [900, no]], car), [1]);
  // Two in Israel, one in Cyprus: the one alone is cut off, wherever the points met a road.
  assert.deepEqual(cutOffSides([[no, no], [no, no], [900, 600]], car), [2]);
  assert.deepEqual(cutOffSides([[600, no], [700, no], [no, 900]], car), [2]);
  assert.deepEqual(cutOffSides([[600, no, no], [no, no, 700], [900, no, 800], [no, 500, no]], [...car, 'car']), [3]);
  // Nobody reaches anything (all of it in the desert): nothing says who.
  assert.equal(cutOffSides([[no], [no], [no]], car), null);
  // A bus rider who gets where one of them does has a way to them.
  assert.deepEqual(cutOffSides([[600, no], [no, 700], [no, 900]], ['car', 'car', 'transit']), [0]);
  // Different points by public transport: there may still be a road.
  assert.equal(cutOffSides([[600, no], [no, 700], [650, no]], ['car', 'transit', 'car']), null);
  assert.deepEqual(cutOffSides([[600, no], [no, 700], [no, no]], ['car', 'transit', 'car']), [2]);
});

test('no point everyone reaches, but by public transport: the places are still looked for', async () => {
  // The bus stops at only one of the points, where the road from the third is closed.
  const base = fakeProvider({ road: 'down' });
  const provider = {
    ...base,
    async travelTimes(origins, destinations, mode) {
      const rows = await base.travelTimes(origins, destinations, mode);
      if (base.calls.searchPlaces.length) return rows;
      return rows.map((row, k) => row.map((t, j) => ((mode === 'transit' ? j === 1 : j !== 1 || k === 0) ? t : null)));
    },
  };
  const result = await findGroupMiddle({ ...baseQuery, modes: ['car', 'transit', 'car'] }, provider);
  assert.equal(result.cutOff, null);
  assert.equal(result.balance.reliable, false);
  assert.ok(result.places.length > 0);
});

/**
 * West of the shore is sea; the shore bulges ~4 km east halfway, as Israel's does
 * between Haifa and Ashkelon.
 */
const shoreLng = (lat) => CENTRE.lng + 0.04 * Math.max(0, 1 - ((lat - CENTRE.lat) / 0.36) ** 2);
const toShore = (d) => (d.lng < shoreLng(d.lat) ? { lat: d.lat, lng: shoreLng(d.lat) } : d);
/** Two people up and down the shore and one just inland: the circle's centre is out at sea. */
const SHORE = [offsetMeters(CENTRE, 0, 40000), offsetMeters(CENTRE, 0, -40000), offsetMeters(CENTRE, 6000, 0)].map((p, i) => ({ label: `נקודה ${i + 1}`, ...p }));

/** `base`, whose roads stop at the shore: like OSRM, it times a drive to a point at sea from the nearest road, and says where that was. */
const byTheSea = (base) => ({
  ...base,
  async travelTimes(origins, destinations, mode) {
    if (mode === 'transit') return base.travelTimes(origins, destinations, mode);
    const met = destinations.map(toShore);
    const m = await base.travelTimes(origins, met, mode);
    m.snapped = destinations.map((d, j) => ({ ...met[j], distance: haversine(d, met[j]) }));
    return m;
  },
});

test('a point the provider timed from a road far off (e.g. at sea) moves to that road', async () => {
  const base = fakeProvider();
  const provider = byTheSea(base);
  const centre = enclosingCircle(SHORE).center;
  assert.ok(centre.lng < shoreLng(centre.lat) - 0.01);
  const result = await findGroupMiddle({ ...baseQuery, points: SHORE }, provider);
  assert.ok(result.midpoint.lng >= shoreLng(result.midpoint.lat) - 1e-9, `middle ${haversine(result.midpoint, toShore(result.midpoint)).toFixed(0)} m out at sea`);
  assert.ok(result.places.length > 0);
  // The places were looked for around the road point too.
  assert.deepEqual(base.calls.searchPlaces[0].center, result.midpoint);
});

test('a point the provider timed from a road nearby stays where it was', async () => {
  // Every point lands on a road a little way off: the ordinary case on land.
  const base = fakeProvider();
  const provider = {
    ...base,
    async travelTimes(origins, destinations, mode) {
      const m = await base.travelTimes(origins, destinations, mode);
      m.snapped = destinations.map((d) => ({ ...offsetMeters(d, 300, 0), distance: 300 }));
      return m;
    },
  };
  const result = await findGroupMiddle(baseQuery, provider);
  assert.ok(haversine(result.midpoint, CENTRE) < 100, `${haversine(result.midpoint, CENTRE)} m off`);
});

test('everyone by transit, which gives out after the first ring: its points at sea move to the road too', async () => {
  // Transit doesn't say how far a point is from a road; the drive that replaces it does.
  const provider = byTheSea(fakeProvider({ transitThrows: 2 }));
  const result = await findGroupMiddle({ ...baseQuery, points: SHORE, modes: ['transit', 'transit', 'transit'] }, provider);
  assert.deepEqual(result.modes, ['car', 'car', 'car']);
  assert.ok(result.midpoint.lng >= shoreLng(result.midpoint.lat) - 1e-9, `middle ${haversine(result.midpoint, toShore(result.midpoint)).toFixed(0)} m out at sea`);
  assert.ok(result.balance.reliable);
});

test('Green Line filter: a point whose road is beyond the line is not a middle', async () => {
  // The centre is inside the line, but the nearest road to it is 1 km east, beyond it.
  const road = offsetMeters(CENTRE, 1000, 0);
  const areas = squareAround(road, 900);
  const base = fakeProvider();
  const provider = {
    ...base,
    async travelTimes(origins, destinations, mode) {
      const met = destinations.map((d) => (haversine(d, CENTRE) < 2000 ? road : d));
      const m = await base.travelTimes(origins, met, mode);
      m.snapped = destinations.map((d, j) => ({ ...met[j], distance: haversine(d, met[j]) }));
      return m;
    },
  };
  assert.ok(!beyondGreenLine(areas, CENTRE) && beyondGreenLine(areas, road));
  const result = await findGroupMiddle({ ...baseQuery, avoidAreas: areas }, provider);
  assert.ok(result.balance.reliable);
  assert.ok(!beyondGreenLine(areas, result.midpoint));
  assert.ok(haversine(result.midpoint, CENTRE) > 2000, 'the centre was timed from beyond the line');
});

test('Green Line filter: the only road between the farthest two runs beyond the line: the area is searched', async () => {
  const avoidAreas = squareAround(CENTRE, 15000);
  const base = fakeProvider();
  const provider = {
    ...base,
    async route(a, b) {
      const { timeline, ...route } = await base.route(a, b);
      return { ...route, path: [offsetMeters(CENTRE, -10000, 0), offsetMeters(CENTRE, 10000, 0)] };
    },
  };
  const result = await findGroupMiddle({ ...baseQuery, avoidAreas }, provider);
  assert.ok(!beyondGreenLine(avoidAreas, result.midpoint));
  assert.ok(result.balance.reliable && result.places.length > 0);
  assert.ok(base.calls.travelTimes.some((c) => c.destinations > 1));
});

test('Green Line filter: the middle stays out of the areas, with a notice', async () => {
  const areas = squareAround(CENTRE, 5000);
  const provider = fakeProvider();
  const result = await findGroupMiddle({ ...baseQuery, avoidAreas: areas }, provider);
  assert.ok(!beyondGreenLine(areas, result.midpoint));
  assert.ok(result.notices.includes('green-line-places-only'));
  // After the farthest two's middle, the centre itself was never timed: only the six ring points.
  assert.deepEqual(provider.calls.travelTimes.slice(0, 2).map((c) => c.destinations), [1, 6]);
});

test('Green Line filter: the whole first ring beyond the line looks further out', async () => {
  const areas = squareAround(CENTRE, 18000); // the first ring is 12 km out
  const provider = fakeProvider();
  const result = await findGroupMiddle({ ...baseQuery, avoidAreas: areas }, provider);
  assert.ok(!beyondGreenLine(areas, result.midpoint));
  assert.ok(result.balance.reliable);
  // Nothing timed in the first ring; the wider one (24 km out) is all outside the square.
  assert.deepEqual(provider.calls.travelTimes.slice(0, 2).map((c) => c.destinations), [1, 6]);
  assert.ok(haversine(result.midpoint, CENTRE) > 18000);
});

test('Green Line filter: someone starting beyond the line turns it off for the middle', async () => {
  const areas = squareAround(TRIANGLE[0], 2000);
  const result = await findGroupMiddle({ ...baseQuery, avoidAreas: areas }, fakeProvider());
  assert.ok(!result.notices.includes('green-line-places-only'));
  assert.ok(haversine(result.midpoint, CENTRE) < 100);
});

test('provider unavailability propagates so the app can switch providers', async () => {
  await assert.rejects(findGroupMiddle(baseQuery, fakeProvider({ failPlaces: true })), ProviderUnavailableError);
});

test('what matters more changes the order, not the places', async () => {
  const result = await findGroupMiddle({ ...baseQuery, priority: 'equal' }, fakeProvider());
  const again = rerankPlaces(result.places, { priority: 'gap' });
  assert.deepEqual(
    again.map((p) => p.id).sort(),
    result.places.map((p) => p.id).sort(),
  );
  for (let i = 1; i < again.length; i++) assert.ok(again[i - 1].score <= again[i].score);
  assert.deepEqual(again[0].times, result.places.find((p) => p.id === again[0].id).times);
});

test('takes 2 to MAX_POINTS starting points', async () => {
  const provider = fakeProvider();
  await assert.rejects(findGroupMiddle({ ...baseQuery, points: [TLV] }, provider), RangeError);
  const many = ringAround(CENTRE, 20000, MAX_POINTS + 1).map((p) => ({ label: 'x', ...p }));
  await assert.rejects(findGroupMiddle({ ...baseQuery, points: many }, provider), RangeError);
  const five = await findGroupMiddle({ ...baseQuery, points: many.slice(0, MAX_POINTS) }, provider);
  assert.ok(five.places.every((p) => p.times.length === MAX_POINTS));
});

test('places near the middle that one side\'s transit does not reach: the search widens, still by transit', async () => {
  for (const near of [3000, 1_000_000]) {
    const provider = fakeProvider();
    const { searchPlaces, travelTimes } = provider;
    let middle = null;
    provider.searchPlaces = async (center, radius, categories, options) => {
      middle = center;
      const places = await searchPlaces(center, radius, categories, options);
      if (radius < 9000) return places;
      return [...places, ...Array.from({ length: 6 }, (_, i) => ({ id: `far-${i}`, name: `far ${i}`, category: 'cafe', ...offsetMeters(center, 100 * i, 8000), source: 'fake' }))];
    };
    provider.travelTimes = async (origins, destinations, mode, opts) => {
      const rows = await travelTimes(origins, destinations, mode, opts);
      if (mode !== 'transit' || !middle) return rows;
      return rows.map((row) => row.map((t, j) => (haversine(middle, destinations[j]) < near ? null : t)));
    };
    const result = await findGroupMiddle({ ...baseQuery, modes: ['car', 'transit', 'car'] }, provider);
    assert.ok(result.places.length >= 6);
    if (near === 3000) {
      assert.deepEqual(result.modes, ['car', 'transit', 'car']);
      assert.deepEqual(result.notices, ['widened']);
      assert.ok(result.places.every((p) => p.id.startsWith('far-')));
    } else {
      // Nothing near or far by transit: driving, to the places nearest the middle.
      assert.deepEqual(result.modes, ['car', 'car', 'car']);
      assert.deepEqual(result.notices, ['transit-no-service']);
      assert.ok(result.places.every((p) => !p.id.startsWith('far-')));
      const radii = provider.calls.searchPlaces.map((c) => c.radius);
      assert.equal(new Set(radii).size, radii.length);
    }
  }
});
