// Scoring candidate places by how fair and how close they are for both sides.

import { durationMinutes } from './format.js';

const isTime = (t) => typeof t === 'number' && Number.isFinite(t) && t >= 0;

/** Minutes of "travel" a great rating is worth; a poor rating costs the same. */
const RATING_WEIGHT_MIN = 6;
/**
 * What the user said matters more, as how much each minute of difference
 * between the sides counts against a place (on top of the average trip):
 * equal  – both sides travel about the same, even if both travel longer;
 * gap    – a bigger gap between the sides is fine, for a place nearer overall;
 * balanced – in between (the longer trip plus 1.2× the difference).
 */
export const PRIORITIES = { equal: 3.5, balanced: 1.7, gap: 0.2 };
/** Penalty (minutes) for a place known to be closed when leaving now. */
const CLOSED_PENALTY_MIN = 15;

/**
 * How much the trips of a group's others count (as a share of their average): a
 * little, so that of two places equally good for the two who are farthest apart, the
 * one nearer everyone else comes first.
 */
const REST_WEIGHT = 0.1;

/**
 * The two trips a place is judged by, {longer, shorter} in seconds. Of two sides:
 * theirs. In a group, the two who are farthest apart (`pair`, their indices) should
 * travel about the same and everyone else less, so: the shorter of those two's, and
 * the longest of all (one of those two's, unless someone else travels longer).
 */
export function fairTrips(times, pair = [0, 1]) {
  return { longer: Math.max(...times), shorter: Math.min(times[pair[0]], times[pair[1]]) };
}

/**
 * The travel part of a score, in minutes: the average of the two trips (see
 * fairTrips) plus the difference between them, weighted by `priority`. A group's
 * others count only a little. Lower is better.
 */
export function travelScore(times, priority = 'balanced', pair = [0, 1]) {
  const { longer, shorter } = fairTrips(times, pair);
  const rest = times.filter((_, i) => !pair.includes(i));
  const restMean = rest.length ? rest.reduce((sum, t) => sum + t, 0) / rest.length : 0;
  const weight = PRIORITIES[priority] ?? PRIORITIES.balanced;
  return ((longer + shorter) / 2 + weight * (longer - shorter) + REST_WEIGHT * restMean) / 60;
}

/**
 * Lower score is better: the average of the two trips plus the difference
 * between them (weighted by `priority`), adjusted by rating (weighted by how
 * many reviews back it up).
 */
export function scorePlace(place, timeA, timeB, options = {}) {
  return scoreTimes(place, [timeA, timeB], options);
}

/** scorePlace for any number of sides: `times` holds each side's trip (seconds), `pair` a group's farthest two. */
export function scoreTimes(place, times, { preferOpen = false, priority = 'balanced', pair } = {}) {
  let score = travelScore(times, priority, pair);
  if (Number.isFinite(place.rating) && place.rating > 0) {
    const confidence = Math.min(1, Math.log10((place.ratingCount || 0) + 1) / 3);
    score -= (place.rating - 4) * RATING_WEIGHT_MIN * confidence;
  }
  if (preferOpen && place.openNow === false) score += CLOSED_PENALTY_MIN;
  return score;
}

/**
 * Attach travel times to each place and sort best-first. Places that either side
 * cannot reach are dropped.
 */
export function rankPlaces(places, timesA, timesB, options = {}) {
  return places
    .map((place, i) => ({ place, timeA: timesA[i], timeB: timesB[i] }))
    .filter(({ timeA, timeB }) => isTime(timeA) && isTime(timeB))
    .map(({ place, timeA, timeB }) => ({
      ...place,
      timeA,
      timeB,
      diff: Math.abs(timeA - timeB),
      score: scorePlace(place, timeA, timeB, options),
    }))
    .sort((x, y) => x.score - y.score);
}

/**
 * rankPlaces for a group: `timesBySide[side][place]`, and in the options `pair`, the
 * two who are farthest apart. Each ranked place carries `times` (one per side, in the
 * sides' order), that `pair`, and `diff`, how far it is from the rule (see fairTrips). Places that anyone cannot reach are dropped.
 */
export function rankGroupPlaces(places, timesBySide, options = {}) {
  return places
    .map((place, i) => ({ place, times: timesBySide.map((row) => row?.[i]) }))
    .filter(({ times }) => times.every(isTime))
    .map(({ place, times }) => ({
      ...place,
      ...groupTimes(times, options.pair),
      score: scoreTimes(place, times, options),
    }))
    .sort((x, y) => x.score - y.score);
}

/** What a group's place carries about its trips. */
export function groupTimes(times, pair = [0, 1]) {
  const { longer, shorter } = fairTrips(times, pair);
  return { times, pair, diff: longer - shorter };
}

/** `ranked` (from rankPlaces or rankGroupPlaces) scored again with other options, e.g. another priority. */
export function rerankPlaces(ranked, options = {}) {
  return ranked
    .map((p) => ({ ...p, score: p.times ? scoreTimes(p, p.times, { ...options, pair: p.pair }) : scorePlace(p, p.timeA, p.timeB, options) }))
    .sort((x, y) => x.score - y.score);
}

/**
 * The best `limit` places, with no category taking more than `perCategory` slots
 * so a mixed search doesn't come back as twenty cafés.
 */
export function pickTop(ranked, { limit = 20, perCategory = Infinity } = {}) {
  const counts = new Map();
  const picked = [];
  const overflow = [];
  for (const p of ranked) {
    const n = counts.get(p.category) || 0;
    if (n < perCategory) {
      counts.set(p.category, n + 1);
      picked.push(p);
    } else {
      overflow.push(p);
    }
    if (picked.length >= limit) break;
  }
  // If the cap left empty slots (few categories selected), fill them in order.
  for (const p of overflow) {
    if (picked.length >= limit) break;
    picked.push(p);
  }
  return picked.sort((x, y) => x.score - y.score);
}

/**
 * 'great' | 'good' | 'fair' — how evenly the trip is split between two sides (of a
 * group's trips, the two that fairTrips gives).
 */
export function fairnessLevel(timeA, timeB) {
  const longer = Math.max(timeA, timeB, 1);
  const diff = Math.abs(timeA - timeB);
  if (diff <= 3 * 60 || diff / longer <= 0.08) return 'great';
  if (diff <= 8 * 60 || diff / longer <= 0.2) return 'good';
  return 'fair';
}

/** How many minutes longer א's trip is than ב's, by the minutes shown for each (minus: ב's is longer). */
export const tripGap = (timeA, timeB) => durationMinutes(timeA) - durationMinutes(timeB);

/** The farthest a station gets from the middle of its line, in % of the line: both ends always show. */
const STATION_MAX_SHIFT = 30;
/** The gap (minutes) that takes it half that far. */
const STATION_HALF_GAP_MIN = 8;

/**
 * Where a place's station sits on its own line, in % from א's end: the middle when both
 * times shown are the same, and otherwise nearer the side that travels less. It
 * exaggerates: drawn to scale (א's share of the two trips), every place worth showing
 * sat near the middle, and rows couldn't be told apart. Each minute moves it, the first
 * ones most.
 */
export function stationPosition(timeA, timeB) {
  const gap = tripGap(timeA, timeB);
  return 50 + (STATION_MAX_SHIFT * gap) / (Math.abs(gap) + STATION_HALF_GAP_MIN);
}

/** Collapse duplicates (same id, or same name within ~60 m) keeping the first. */
export function dedupePlaces(places) {
  const seenIds = new Set();
  const kept = [];
  for (const p of places) {
    if (seenIds.has(p.id)) continue;
    const near = kept.find(
      (k) =>
        k.name === p.name &&
        Math.abs(k.lat - p.lat) < 0.0006 &&
        Math.abs(k.lng - p.lng) < 0.0006,
    );
    if (near) continue;
    seenIds.add(p.id);
    kept.push(p);
  }
  return kept;
}
