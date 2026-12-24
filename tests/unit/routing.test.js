// The free routing servers (OSRM): what happens when one of them doesn't answer.

import { test } from 'node:test';
import assert from 'node:assert/strict';

const FIRST = 'routing.openstreetmap.de';
const SECOND = 'router.project-osrm.org';
const MIN = 60 * 1000;
const a = { lat: 32.08, lng: 34.7 };
const b = { lat: 32.08, lng: 34.9 };

/**
 * A fresh provider on a fake clock, with fake servers: `servers[host]` is how one answers:
 * 'ok', 'hang' (accepts and never answers), 'slow' (answers after 12 seconds), or an HTTP status.
 */
async function setup(t, servers) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-10-21T18:30:00Z') });
  const asked = [];
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', (url, { signal }) => {
    const u = new URL(url);
    asked.push(u.host);
    const answer = servers[u.host];
    if (answer === 'hang' || answer === 'slow') {
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        if (answer === 'slow') setTimeout(() => resolve(reply(u)), 12000);
      });
    }
    if (answer !== 'ok') return Promise.resolve(new Response('{}', { status: answer }));
    return Promise.resolve(reply(u));
  });
  const reply = (u) => {
    if (u.pathname.includes('/route/')) {
      const coordinates = [[a.lng, a.lat], [b.lng, b.lat]];
      return Response.json({ code: 'Ok', routes: [{ distance: 1, duration: 1200, geometry: { coordinates }, legs: [{ annotation: { duration: [1200] } }] }] });
    }
    const [sources, targets] = ['sources', 'destinations'].map((k) => u.searchParams.get(k).split(';'));
    return Response.json({ code: 'Ok', durations: sources.map(() => targets.map(() => 600)) });
  };
  // A new copy of the module, so no test starts with what another one learned.
  const { createOsmProvider } = await import(`../../site/js/providers/osm.js?${encodeURIComponent(t.name)}`);
  const osm = createOsmProvider();
  /** Run `fn` to its end, moving the clock on; -> its value and the seconds it took. */
  const timed = async (fn) => {
    const start = Date.now();
    let settled = null;
    fn().then((value) => (settled = { value }), (error) => (settled = { error }));
    for (let i = 0; i < 1000 && !settled; i++) {
      for (let k = 0; k < 5; k++) await new Promise((resolve) => setImmediate(resolve));
      if (!settled) t.mock.timers.tick(250);
    }
    assert.ok(settled, 'never finished');
    return { ...settled, seconds: (Date.now() - start) / 1000 };
  };
  /** What a search asks for: the way, and then times from both sides, twice. */
  const search = async () => {
    const route = await osm.route(a, b);
    const times = await osm.travelTimes([a, b], [a, b], 'car');
    await osm.travelTimes([a, b], [a, b], 'car');
    return [route.durationSec, times];
  };
  return { osm, asked, timed, search, servers };
}

const FOUND = [1200, [[600, 600], [600, 600]]];

test('a routing server that hangs is waited for once, and then the other one is asked first', async (t) => {
  const { asked, timed, search, servers } = await setup(t, { [FIRST]: 'hang', [SECOND]: 'ok' });
  const first = await timed(search);
  assert.deepEqual(first.value, FOUND);
  assert.ok(first.seconds < 15, `${first.seconds} s`);
  assert.deepEqual(asked, [FIRST, SECOND, SECOND, SECOND]);
  const second = await timed(search);
  assert.deepEqual(second.value, FOUND);
  assert.ok(second.seconds < 5, `${second.seconds} s`);
  assert.equal(asked.filter((host) => host === FIRST).length, 1);
  // Later it gets another chance, and if it answers it's the first again.
  servers[FIRST] = 'ok';
  t.mock.timers.tick(6 * MIN);
  asked.length = 0;
  await timed(search);
  assert.deepEqual(asked, [FIRST, FIRST, FIRST]);
});

test('requests waiting behind a routing server that hangs don\'t wait for it too', async (t) => {
  const { osm, timed } = await setup(t, { [FIRST]: 'hang', [SECOND]: 'ok' });
  const { value, seconds } = await timed(() => Promise.all([1, 2, 3].map(() => osm.travelTimes([a], [b], 'car'))));
  assert.deepEqual(value, [[[600]], [[600]], [[600]]]);
  assert.ok(seconds < 16, `${seconds} s`);
});

test('a routing server that is resting is still asked when the other one fails', async (t) => {
  const { asked, timed, search, servers } = await setup(t, { [FIRST]: 503, [SECOND]: 'ok' });
  await timed(search);
  Object.assign(servers, { [FIRST]: 'ok', [SECOND]: 503 });
  asked.length = 0;
  assert.deepEqual((await timed(search)).value, FOUND);
  assert.deepEqual(asked, [SECOND, FIRST, FIRST, FIRST]);
  // Both down: a message for the user, not an endless wait.
  Object.assign(servers, { [FIRST]: 'hang', [SECOND]: 'hang' });
  const { error, seconds } = await timed(search);
  assert.match(error.userMessage, /לא הצלחנו לחשב את הדרך/);
  assert.ok(seconds < 35, `${seconds} s`);
});

test('a routing server that is only slow gets its full time when the other one is down', async (t) => {
  for (const [first, second] of [[503, 'slow'], ['slow', 503]]) {
    await t.test(`${first}, ${second}`, async (t) => {
      const { timed, search } = await setup(t, { [FIRST]: first, [SECOND]: second });
      const { value, error, seconds } = await timed(search);
      assert.deepEqual(value, FOUND, error?.message);
      assert.ok(seconds < 75, `${seconds} s`); // three requests of 12 s, each cut short once first
    });
  }
});

test('a request a routing server refuses doesn\'t make it rest', async (t) => {
  const { osm, asked, timed, servers } = await setup(t, { [FIRST]: 400, [SECOND]: 'ok' });
  await timed(() => osm.route(a, b));
  servers[FIRST] = 'ok';
  asked.length = 0;
  await timed(() => osm.route(a, b));
  assert.deepEqual(asked, [FIRST]);
});
