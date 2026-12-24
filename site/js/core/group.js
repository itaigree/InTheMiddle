// The search for three or more people. (Two people use core/search.js, which finds
// the middle along the road between them.) The rule for a group: the two who are
// farthest apart travel about the same, and everyone else travels less.
//
//   1. Take the two who are farthest apart (as the crow flies, counting public
//      transport as slower) and find the point on the road between them where their
//      trips take the same time, as search.js does for two people.
//   2. Time the others to it. If those two do travel about the same and nobody else
//      travels longer, that's the middle.
//   3. Otherwise (three about as far apart, or no road between those two) look in the
//      area the group surrounds. Start at the centre of the smallest circle around
//      everyone, time a ring of points around it from every side, and move to the one
//      whose longest trip is shortest; then try a tighter ring around that. It can
//      never pick a point worse for everyone.
//   4. Search for places around the middle and rank them by the same rule (ranking.js).
//
// Someone who was to go by public transport may turn out to drive (no service today, or
// the times can't be had). Whenever that happens the middle is found again, so it's
// the one drivers get; times already known aren't asked for twice.
//
// The middle doesn't depend on the priority, so changing that later re-sorts without
// searching again. Steps 1 and 2 usually cost one route (it comes with the driving
// times along it) and one travel-time lookup per other person; the rings cost (people ×
// points) lookups, which Google bills, so they are kept small: 7 points, then 6.

import { haversine, offsetMeters, metersFrom, farthestPair, samplePath, pointAtFraction, valuesAlongPath } from './geo.js';
import { searchRadii, SAMPLE_FRACTIONS, findEqualTimeFraction } from './midpoint.js';
import { rankGroupPlaces, dedupePlaces, fairnessLevel } from './ranking.js';
import { selectCandidates, routeInside, hasTimeline, MAX_CANDIDATES, MIN_PLACES, TIMELINE_FRACTIONS } from './search.js';
import { insideAlong } from './detour.js';
import { beyondGreenLine } from './green-line.js';
import { ProviderUnavailableError, isAbortError } from '../providers/errors.js';

/** The most starting points a search takes. */
export const MAX_POINTS = 5;
/** Points on each ring around the current best guess. */
const RING_POINTS = 6;
/** The first ring's radius, as a share of the enclosing circle's radius. */
const FIRST_RING = 0.4;
/** Rings never shrink below this (a group from one town still looks around it). */
const MIN_RING_M = 1500;
/** A straight line underestimates the road; scale it to a typical detour (as search.js does). */
const ROAD_FACTOR = 1.3;
/** How much longer than the two farthest apart someone else may travel to their middle (seconds). */
const PAIR_SLACK_SEC = 60;
/**
 * A sample the provider timed from a road farther off than this (e.g. one at sea)
 * moves to that road: the times are the road's, and the middle shouldn't be in the water.
 */
const SNAP_MOVE_M = 500;

/** Thrown when someone who was to go by transit turns out to drive (findGroupMiddle starts over). */
const SWITCHED = Symbol('switched to driving');

const isTime = (t) => typeof t === 'number' && Number.isFinite(t) && t >= 0;

/**
 * The smallest circle that holds all the points: {center: {lat, lng}, radius}
 * (meters). Brute force over every pair and triple, which is plenty for a
 * handful of points.
 */
export function enclosingCircle(points) {
  if (!points.length) throw new Error('enclosingCircle: no points');
  const origin = points[0];
  const xy = points.map((p) => toXY(origin, p));
  const circles = [];
  for (let i = 0; i < xy.length; i++) {
    circles.push({ x: xy[i].x, y: xy[i].y, r: 0 });
    for (let j = i + 1; j < xy.length; j++) {
      const p = xy[i];
      const q = xy[j];
      circles.push({ x: (p.x + q.x) / 2, y: (p.y + q.y) / 2, r: Math.hypot(p.x - q.x, p.y - q.y) / 2 });
      for (let k = j + 1; k < xy.length; k++) {
        const c = circumcircle(p, q, xy[k]);
        if (c) circles.push(c);
      }
    }
  }
  // A meter of slack for rounding: every point is on or inside.
  const holdsAll = (c) => xy.every((p) => Math.hypot(p.x - c.x, p.y - c.y) <= c.r + 1);
  const best = circles.filter(holdsAll).sort((a, b) => a.r - b.r)[0];
  return { center: offsetMeters(origin, best.x, best.y), radius: best.r };
}

/** `count` points evenly around `center`, `radius` meters away, the first `rotation` degrees east of north. */
export function ringAround(center, radius, count = RING_POINTS, rotation = 0) {
  return Array.from({ length: count }, (_, i) => {
    const angle = ((rotation + (i * 360) / count) * Math.PI) / 180;
    return offsetMeters(center, radius * Math.sin(angle), radius * Math.cos(angle));
  });
}

/**
 * Which of the sampled points is fairest for the group: among the points everyone
 * can reach, the index of the one whose longest trip is shortest (on a tie, the
 * shorter trips on average), or -1. `rows[side][point]` are travel times in seconds.
 *
 * The longest trip is what the enclosing circle approximates and what the summary
 * reports, and a point worse for everyone can never win by it. (By the measure places
 * are ranked by it could, since that one rewards a smaller gap.)
 * The middle doesn't depend on the priority, so changing it still only re-sorts.
 */
export function fairestPoint(rows, count) {
  let best = -1;
  let bestLongest = Infinity;
  let bestMean = Infinity;
  for (let j = 0; j < count; j++) {
    const times = rows.map((row) => row[j]);
    if (!times.every(isTime)) continue;
    const longest = Math.max(...times);
    const mean = times.reduce((sum, t) => sum + t, 0) / times.length;
    if (longest < bestLongest || (longest === bestLongest && mean < bestMean)) {
      bestLongest = longest;
      bestMean = mean;
      best = j;
    }
  }
  return best;
}

/**
 * Who has no way by road to the rest (e.g. an address abroad): the indices of those
 * sides, or null when nobody is known to be cut off. `rows[side][point]` are travel
 * times in seconds. Two people who reach one point have a way to each other, so
 * drivers who only reach different points have no road between them; if that leaves
 * several parts, the smallest is the one cut off. (A point that public transport
 * doesn't reach says nothing about the roads.)
 */
export function cutOffSides(rows, modes) {
  let parts = []; // {sides, points}: who shares a point, and all the points they reach
  const nowhere = [];
  rows.forEach((row, i) => {
    const reached = row.flatMap((t, j) => (isTime(t) ? [j] : []));
    if (!reached.length) {
      if (modes[i] !== 'transit') nowhere.push(i);
      return;
    }
    const joined = parts.filter((p) => reached.some((j) => p.points.has(j)));
    parts = parts.filter((p) => !joined.includes(p));
    parts.push({ sides: [...joined.flatMap((p) => p.sides), i], points: new Set([...joined.flatMap((p) => [...p.points]), ...reached]) });
  });
  const apart = parts.map((p) => p.sides).filter((sides) => sides.some((i) => modes[i] !== 'transit'));
  if (nowhere.length) apart.push(nowhere);
  if (apart.length < 2) return null;
  return apart.reduce((least, sides) => (sides.length <= least.length ? sides : least));
}

/**
 * The time to `fraction` of a road, by the times to points on it (at `fractions`, in
 * order): between the nearest ones with a time on either side, or null.
 */
function timeBetween(fractions, times, fraction) {
  let before = -1;
  let after = -1;
  fractions.forEach((f, k) => {
    if (!isTime(times[k])) return;
    if (f <= fraction) before = k;
    if (f >= fraction && after < 0) after = k;
  });
  if (before < 0 || after < 0) return null;
  if (before === after) return times[before];
  const share = (fraction - fractions[before]) / (fractions[after] - fractions[before]);
  return times[before] + share * (times[after] - times[before]);
}

/**
 * @param {object} query
 * @param {{label: string, lat: number, lng: number}[]} query.points  2..MAX_POINTS starting points
 * @param {('car'|'transit')[]} [query.modes]  one per point (default: car)
 * @param {string[]} query.categories
 * @param {Date|null} query.departure  null = leave now
 * @param {'equal'|'balanced'|'gap'} [query.priority]  what matters more (see ranking.js)
 * @param {object[]} [query.avoidAreas]  the areas beyond the Green Line, to keep the middle out of
 * @param {(place: object) => boolean} [query.placeFilter]  which places to keep
 * @param {object} provider  see js/providers/README.md
 * @param {{onProgress?: (step: string) => void}} [hooks]
 */
export async function findGroupMiddle(query, provider, { onProgress = () => {} } = {}) {
  const { points, categories, departure } = query;
  if (!Array.isArray(points) || points.length < 2 || points.length > MAX_POINTS) {
    throw new RangeError(`findGroupMiddle: 2 to ${MAX_POINTS} points`);
  }
  const keep = query.placeFilter || (() => true);
  const notices = [];
  const addNotice = (n) => {
    if (!notices.includes(n)) notices.push(n);
  };
  const opts = { departure };
  const modes = points.map((_, i) => (query.modes?.[i] === 'transit' ? 'transit' : 'car'));
  if (!provider.supportsTransit && modes.includes('transit')) {
    modes.fill('car');
    notices.push('transit-unsupported');
  }

  // With the Green Line filter, the middle stays inside the line (unless someone
  // starts beyond it: then, as for two people, nothing is kept out). The road between
  // the two farthest apart is kept inside too; the others' ways there aren't checked.
  const avoid = query.avoidAreas && !points.some((p) => beyondGreenLine(query.avoidAreas, p)) ? query.avoidAreas : null;
  if (avoid) notices.push('green-line-places-only');
  const allowed = (p) => !avoid || !beyondGreenLine(avoid, p);

  const everyone = points.map((_, i) => i);
  const keyOf = (p) => `${p.lat},${p.lng}`;
  /** Every travel time asked for: a starting point and mode -> Map(destination -> seconds or null). */
  const known = new Map();
  /** Side i's, in its mode now. (People starting from the same place share them.) */
  const knownTimes = (i) => {
    const from = `${keyOf(points[i])} ${modes[i]}`;
    if (!known.has(from)) known.set(from, new Map());
    return known.get(from);
  };
  /** Where the provider met the road for a destination, when it says (see providers/README.md). */
  const roads = new Map();

  /**
   * These sides (and whoever starts where they do, the same way) can't go by transit
   * after all: they drive, and whoever asked starts over (see SWITCHED).
   */
  function drive(sides, notice) {
    addNotice(notice);
    const theirs = new Set(sides.map(knownTimes));
    for (const i of everyone.filter((k) => theirs.has(knownTimes(k)))) modes[i] = 'car';
    throw SWITCHED;
  }

  /**
   * Travel times (seconds, or null) from `sides` to `dests`, as rows[side][dest]. Only
   * what isn't known yet is asked for (it's billed): one request per mode, for all who
   * lack the same times. When a transit request fails outright (as opposed to finding
   * no service), everyone drives: the next one would most likely fail too, and the
   * free server can take most of a minute to.
   */
  async function timesTo(dests, sides = everyone) {
    const requests = new Map(); // mode and destinations -> {mode, missing, from: Map(times -> starting point)}
    for (const i of sides) {
      const times = knownTimes(i);
      const missing = dests.filter((d) => !times.has(keyOf(d)));
      if (!missing.length) continue;
      const same = [modes[i], ...missing.map(keyOf)].join(' ');
      if (!requests.has(same)) requests.set(same, { mode: modes[i], missing, from: new Map() });
      requests.get(same).from.set(times, points[i]);
    }
    let transitFailed = false;
    await Promise.all(
      [...requests.values()].map(async ({ mode, missing, from }) => {
        try {
          const rows = await provider.travelTimes([...from.values()], missing, mode, opts);
          [...from.keys()].forEach((times, k) => missing.forEach((d, j) => times.set(keyOf(d), rows[k]?.[j] ?? null)));
          rows.snapped?.forEach((road, j) => road && roads.set(keyOf(missing[j]), road));
        } catch (err) {
          if (mode !== 'transit' || err instanceof ProviderUnavailableError || isAbortError(err)) throw err;
          console.warn('transit routing failed; everyone will drive', err);
          transitFailed = true;
        }
      }),
    );
    if (transitFailed) drive(everyone.filter((i) => modes[i] === 'transit'), 'transit-error');
    return points.map((_, i) => (sides.includes(i) ? dests.map((d) => knownTimes(i).get(keyOf(d))) : null));
  }

  /** After asking for several points: whoever has reached nothing by transit (Shabbat, night) drives. */
  function needService(sides) {
    const without = sides.filter((i) => modes[i] === 'transit' && ![...knownTimes(i).values()].some(isTime));
    if (without.length) drive(without, 'transit-no-service');
  }

  /**
   * Where a point that was timed is: one timed from a road far off (e.g. a point at sea)
   * is that road, for the tighter ring, the middle and the place search alike. Null
   * when that road is beyond the Green Line: it's no place to meet.
   */
  function whereTimed(p) {
    const road = roads.get(keyOf(p));
    const at = road?.distance > SNAP_MOVE_M ? { lat: road.lat, lng: road.lng } : p;
    return allowed(at) ? at : null;
  }

  /** The road between sides i and j: {path, timeline, bypass}, or null (none, or the route server is down). */
  const roadsBetween = new Map();
  async function roadBetween(i, j) {
    const ends = `${keyOf(points[i])} ${keyOf(points[j])}`;
    if (!roadsBetween.has(ends)) {
      let route = null;
      let bypass = null;
      try {
        if (avoid) ({ route, bypass } = await routeInside(provider, points[i], points[j], avoid, opts));
        else route = await provider.route(points[i], points[j], opts);
      } catch (err) {
        if (err instanceof ProviderUnavailableError || isAbortError(err)) throw err;
        console.warn('route failed, looking in the area between everyone', err);
      }
      const usable = route?.path?.length >= 2;
      roadsBetween.set(ends, usable ? { path: route.path, timeline: hasTimeline(route.path, route.timeline) ? route.timeline : null, bypass } : null);
    }
    return roadsBetween.get(ends);
  }

  /**
   * The point on the road between the farthest two (`pair`) where their trips take the
   * same time, as search.js finds it for two people, with everyone's times to it:
   * {at, times, reliable, bypass}; or null when there's no such point.
   */
  async function roadMiddle([i, j]) {
    const road = await roadBetween(i, j);
    if (!road) return null;
    const { path, timeline, bypass } = road;
    const fractions = timeline && modes[i] === 'car' && modes[j] === 'car' ? TIMELINE_FRACTIONS : SAMPLE_FRACTIONS;
    // Driving times come with the route: i drives it forward, j in reverse.
    const along = timeline && valuesAlongPath(path, timeline, fractions);
    const drives = (k) => along && modes[k] === 'car';
    const others = [i, j].filter((k) => !drives(k));
    const timed = others.length ? await timesTo(samplePath(path, fractions), others) : [];
    needService(others);
    const total = timeline?.[timeline.length - 1];
    const balance = findEqualTimeFraction(fractions, drives(i) ? along : timed[i], drives(j) ? along.map((t) => total - t) : timed[j]);
    let at = pointAtFraction(path, balance.fraction);
    let { fraction } = balance;
    if (!allowed(at)) {
      // Beyond the line: the nearest point of the road inside it.
      const inside = insideAlong(avoid, path, fraction);
      if (!inside) return null;
      at = inside.point;
      fraction = inside.fraction;
    }
    // Those two's driving times to it are the road's. (Asked for, one of them would be timed
    // to the other side of a divided road: on to the next interchange, and back.)
    if (along) {
      const [there] = valuesAlongPath(path, timeline, [fraction]);
      if (drives(i)) knownTimes(i).set(keyOf(at), there);
      if (drives(j)) knownTimes(j).set(keyOf(at), total - there);
    }
    const times = (await timesTo([at])).map(([t]) => t);
    // A bus may not stop right there: go by where it stops along the road on both sides.
    const unknown = everyone.filter((k) => modes[k] === 'transit' && !isTime(times[k]));
    if (unknown.length) {
      const stops = await timesTo(samplePath(path, SAMPLE_FRACTIONS), unknown);
      needService(unknown);
      for (const k of unknown) times[k] = timeBetween(SAMPLE_FRACTIONS, stops[k], fraction);
    }
    const met = whereTimed(at);
    return met && { at: met, times, reliable: balance.reliable && Math.abs(fraction - balance.fraction) <= 0.05, bypass };
  }

  /**
   * The group's middle, by the modes known now: {midpoint, balance, bypass, pair,
   * cutOff}. `pair` are the farthest two; `cutOff`, see cutOffSides.
   */
  async function middleNow() {
    const pair = farthestPair(points, modes);
    const byRoad = await roadMiddle(pair);
    if (byRoad) {
      const { times } = byRoad;
      const longer = Math.max(times[pair[0]], times[pair[1]]);
      // Those two travel about the same, and nobody travels longer: that's the rule.
      if (times.every((t) => isTime(t) && t <= longer + PAIR_SLACK_SEC) && fairnessLevel(times[pair[0]], times[pair[1]]) !== 'fair') {
        return { midpoint: byRoad.at, balance: { time: Math.max(...times), reliable: byRoad.reliable }, bypass: byRoad.bypass, pair, cutOff: null };
      }
    }

    // {at, times}, starting with the road's middle: one more point whose times are known.
    const samples = byRoad ? [byRoad] : [];
    const rows = () => points.map((_, i) => samples.map(({ times }) => times[i]));
    /** Time the allowed ones of `candidates` and add them to the samples. Returns whether any was added. */
    async function sample(candidates) {
      const before = samples.length;
      const fresh = candidates.filter(allowed);
      if (fresh.length) {
        const timed = await timesTo(fresh);
        needService(everyone);
        fresh.forEach((p, j) => {
          const at = whereTimed(p);
          if (at) samples.push({ at, times: timed.map((row) => row[j]) });
        });
      }
      return samples.length > before;
    }

    const circle = enclosingCircle(points);
    const ring = Math.max(MIN_RING_M, circle.radius * FIRST_RING);
    // All of it beyond the Green Line: look further out for somewhere inside.
    if (!(await sample([circle.center, ...ringAround(circle.center, ring)]))) await sample(ringAround(circle.center, ring * 2, RING_POINTS, 30));
    let best = fairestPoint(rows(), samples.length);
    if (best >= 0) {
      await sample(ringAround(samples[best].at, ring / 2, RING_POINTS, 30));
      best = fairestPoint(rows(), samples.length);
      return { midpoint: samples[best].at, balance: { time: Math.max(...samples[best].times), reliable: true }, bypass: null, pair, cutOff: null };
    }
    // Nowhere everyone can reach: a point some can, or the plain centre (nothing inside the line).
    return { midpoint: samples[0]?.at || circle.center, balance: { time: null, reliable: false }, bypass: null, pair, cutOff: cutOffSides(rows(), modes) };
  }

  /** middleNow, over again each time someone turns out to drive (what was found was for the bus). */
  async function findMiddle() {
    for (;;) {
      try {
        return await middleNow();
      } catch (err) {
        if (err !== SWITCHED) throw err;
      }
    }
  }

  onProgress('balance');
  let middle = await findMiddle();
  // How far the group travels, in the terms search.js sizes its search area by: the
  // length of a route through the middle.
  const spanAround = (midpoint) => ((2 * points.reduce((sum, p) => sum + haversine(midpoint, p), 0)) / points.length) * ROAD_FACTOR;
  let radii = searchRadii(spanAround(middle.midpoint));
  let radius = radii[0];
  let ranked = [];
  /** The places found around the middle, one list per step of the search radius. */
  let areas = [];
  const maxCandidates = Math.min(MAX_CANDIDATES, provider.maxCandidates || MAX_CANDIDATES);

  /**
   * Someone who was to go by transit drives, so the middle is another. If it barely
   * moved, the same places still fit, and the map keeps showing the area that was
   * actually searched (the old midpoint).
   */
  async function rebalance() {
    const next = await findMiddle();
    if (haversine(middle.midpoint, next.midpoint) <= Math.min(radius / 2, 1000)) {
      middle = { ...next, midpoint: middle.midpoint };
      return;
    }
    middle = next;
    radii = searchRadii(spanAround(middle.midpoint));
    radius = radii[0];
    areas = [];
  }

  // Someone with no road to the rest: no place could have everyone's times, so don't
  // spend (billed) requests on looking for one, wider and wider.
  // Otherwise usually one pass; one more for each time someone switches to driving.
  passes: while (!middle.cutOff) {
    onProgress('places');
    // As for two people: too few places (or none everyone can reach) around the
    // middle widens the search step by step; no place is timed twice.
    const found = [];
    const checked = new Set();
    const reached = new Set(); // the sides that got to some place
    for (let step = 0; step < radii.length && !ranked.length; step++) {
      radius = radii[step];
      if (step) onProgress('wider');
      // The filter goes along, so a provider can apply it before it keeps the best
      // few of each category.
      areas[step] ??= await provider.searchPlaces(middle.midpoint, radius, categories, { keep });
      found.push(...areas[step]);
      const places = dedupePlaces(found).filter(keep);
      if (places.length < MIN_PLACES && step < radii.length - 1) continue;
      const candidates = selectCandidates(
        places.filter((p) => !checked.has(p.id)),
        maxCandidates,
      );
      if (!candidates.length) continue;
      for (const p of candidates) checked.add(p.id);

      onProgress('times');
      let rows;
      try {
        rows = await timesTo(candidates);
      } catch (err) {
        if (err !== SWITCHED) throw err;
        await rebalance();
        continue passes;
      }
      rows.forEach((row, i) => row.some(isTime) && reached.add(i));
      ranked = rankGroupPlaces(candidates, rows, { preferOpen: !departure, priority: query.priority, pair: middle.pair });
    }
    // There is transit around the middle, but none of the places, near or far, can be
    // reached by it: they drive after all, and the middle is found again (the same
    // places are kept if it barely moved). (All of those by transit, when each got
    // somewhere but nowhere everyone did.)
    const byTransit = ranked.length || !checked.size ? [] : everyone.filter((i) => modes[i] === 'transit');
    const nowhere = byTransit.filter((i) => !reached.has(i));
    const stranded = nowhere.length ? nowhere : byTransit;
    if (!stranded.length) break;
    addNotice('transit-no-service');
    for (const i of stranded) modes[i] = 'car';
    await rebalance();
  }
  if (middle.bypass) notices.push(middle.bypass === 'failed' ? 'bypass-failed' : 'bypass');
  if (areas.some((places) => places?.partial)) notices.push('places-partial');
  if (radius > radii[0] && !middle.cutOff) notices.push('widened');

  return {
    providerId: provider.id,
    group: true,
    points,
    modes,
    categories,
    departure,
    route: null,
    routeMeters: spanAround(middle.midpoint),
    midpoint: middle.midpoint,
    radius,
    balance: middle.balance,
    priority: query.priority || 'balanced',
    places: ranked,
    cutOff: middle.cutOff,
    notices,
  };
}

// Flat x/y meters around `origin`, for the circle geometry (offsetMeters undoes it).
function toXY(origin, p) {
  const { east, north } = metersFrom(origin, p);
  return { x: east, y: north };
}

function circumcircle(a, b, c) {
  const d = 2 * (a.x * (b.y - c.y) + b.x * (c.y - a.y) + c.x * (a.y - b.y));
  if (Math.abs(d) < 1e-9) return null; // in a line: a pair's circle covers it
  const a2 = a.x ** 2 + a.y ** 2;
  const b2 = b.x ** 2 + b.y ** 2;
  const c2 = c.x ** 2 + c.y ** 2;
  const x = (a2 * (b.y - c.y) + b2 * (c.y - a.y) + c2 * (a.y - b.y)) / d;
  const y = (a2 * (c.x - b.x) + b2 * (a.x - c.x) + c2 * (b.x - a.x)) / d;
  return { x, y, r: Math.hypot(a.x - x, a.y - y) };
}
