import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fairnessText, gapText, groupFairnessText } from '../../site/js/ui/results.js';
import { groupTimes, stationPosition } from '../../site/js/core/ranking.js';
import { formatDuration } from '../../site/js/core/format.js';

test('two sides: the difference is that of the minutes the card shows', () => {
  const labels = { a: 'חיפה', b: 'ירושלים' };
  const pair = (timeA, timeB) => fairnessText({ timeA, timeB, diff: Math.abs(timeA - timeB) }, labels);
  // Shown as 47 and 49: rounded on its own, the difference (2.6 minutes) came out as 3.
  assert.equal(pair(46.5 * 60, 49.1 * 60).text, '2 דק׳ יותר מירושלים');
  // Shown as 49 and 47: 1.3 minutes.
  assert.equal(pair(48.6 * 60, 47.3 * 60).text, '2 דק׳ יותר מחיפה');
  // Under a minute apart, and shown apart: said.
  assert.equal(pair(47.4 * 60, 47.6 * 60).text, '1 דק׳ יותר מירושלים');
  // Close to a minute apart, and shown the same.
  assert.equal(pair(47.4 * 60, 46.5 * 60).text, 'אותו זמן נסיעה משני הצדדים');
  // Long trips, a side with no name, trips of seconds (shown as a minute).
  assert.equal(pair(135 * 60, 60 * 60).text, 'שעה ו-15 דק׳ יותר מחיפה');
  assert.equal(fairnessText({ timeA: 600, timeB: 1200 }).text, '10 דק׳ יותר לצד ב׳');
  assert.equal(pair(0, 50).text, 'אותו זמן נסיעה משני הצדדים');
  // How fair it is goes by the trips themselves.
  assert.equal(pair(20 * 60, 24 * 60).level, 'good');
  assert.equal(pair(48.6 * 60, 47.3 * 60).level, 'great');

  // Every pair of times up to an hour, 7 seconds apart: the sentence is what the two shown come to.
  const minutes = (text) => Number(text.match(/^(\d+) דק׳/)?.[1] ?? 60);
  for (let timeA = 0; timeA < 3600; timeA += 97) {
    for (let timeB = 0; timeB < 3600; timeB += 7) {
      const { text } = pair(timeA, timeB);
      const [a, b] = [timeA, timeB].map((t) => minutes(formatDuration(t)));
      const expected = a === b ? 'אותו זמן נסיעה משני הצדדים' : `${Math.abs(a - b)} דק׳ יותר מ${a > b ? 'חיפה' : 'ירושלים'}`;
      assert.equal(text, expected, `${timeA} and ${timeB} seconds, shown as ${a} and ${b}`);
    }
  }
});

test('a row says the gap between its two times, short', () => {
  const gap = (a, b) => gapText({ timeA: a * 60, timeB: b * 60 });
  assert.deepEqual(gap(32, 40), { text: 'פער 8 דק׳', said: 'פער 8 דק׳ בין הצדדים' });
  assert.equal(gap(40, 32).text, 'פער 8 דק׳');
  assert.equal(gap(47.4, 47.6).text, 'פער 1 דק׳');
  assert.equal(gap(60, 132).text, 'פער שעה ו-12 דק׳');
  assert.equal(gap(60, 120).text, 'פער שעה');
  // The same, by the minutes shown. Heard before the times, "same time" alone wouldn't say whose, and "gap" between what.
  assert.deepEqual(gap(47.4, 46.5), { text: 'אותו זמן', said: 'אותו זמן משני הצדדים' });
});

test('the row, its station and the picked place always say the same', () => {
  for (let timeA = 0; timeA < 5400; timeA += 97) {
    for (let timeB = 0; timeB < 5400; timeB += 71) {
      const place = { timeA, timeB };
      const { text } = gapText(place);
      const sentence = fairnessText(place, { a: 'חיפה', b: 'ירושלים' }).text;
      const station = stationPosition(timeA, timeB);
      const about = `${timeA} and ${timeB} seconds: ${text} | ${sentence} | ${station}%`;
      if (text === 'אותו זמן') {
        assert.equal(sentence, 'אותו זמן נסיעה משני הצדדים', about);
        assert.equal(station, 50, about);
      } else {
        const [, difference, longer] = sentence.match(/^(.+) יותר מ(.+)$/);
        assert.equal(text, `פער ${difference}`, about);
        assert.equal(longer, station > 50 ? 'חיפה' : 'ירושלים', about);
      }
    }
  }
});

/** `pair`: the two who are farthest apart (default: the first two). */
const said = (minutes, labels, pair) => groupFairnessText(groupTimes(minutes.map((m) => m * 60), pair), labels);
const text = (...args) => said(...args).text;
const THREE = ['ירושלים', 'ירוחם', 'נטע'];
const FIVE = ['חיפה', 'תל אביב', 'ירושלים', 'באר שבע', 'אילת'];

test('a group\'s fairness is said of the two who are farthest apart', () => {
  assert.equal(text([60, 60, 20], THREE), 'אותו זמן מירושלים ומירוחם, ומנטע פחות');
  assert.equal(text([48, 60, 20], THREE), '12 דק׳ יותר מירוחם מאשר מירושלים, ומנטע פחות');
  assert.equal(text([60, 50, 30, 20, 10], FIVE), '10 דק׳ יותר מחיפה מאשר מתל אביב, ומהשאר פחות');
  // A few seconds don't decide who is named first.
  assert.equal(text([59.5, 60, 20], THREE), 'אותו זמן מירושלים ומירוחם, ומנטע פחות');
  // A starting point with no name goes by its letter.
  assert.equal(text([60, 60, 20], ['ירושלים', '', 'נטע']), 'אותו זמן מירושלים ומנקודה ב׳, ומנטע פחות');
});

test('"less" is only said of those who travel less than both', () => {
  assert.equal(text([60, 60, 60], THREE), 'אותו זמן נסיעה לכולם');
  assert.equal(text([60, 60.5, 59.8], THREE), 'אותו זמן נסיעה לכולם');
  assert.equal(text([60, 60, 40, 40, 20], FIVE), 'אותו זמן מחיפה ומתל אביב, ומהשאר פחות');
  // As short as the shorter one: named with it.
  assert.equal(text([60, 40, 40], THREE), '20 דק׳ יותר מירושלים מאשר מירוחם ומנטע');
  assert.equal(text([60, 40, 40.2, 20], FIVE), '20 דק׳ יותר מחיפה מאשר מתל אביב ומירושלים, ומבאר שבע פחות');
  // In between: nothing is said of them.
  assert.equal(text([60, 40, 55], THREE), '20 דק׳ יותר מירושלים מאשר מירוחם');
  assert.equal(text([60, 40, 50, 20], FIVE), '20 דק׳ יותר מחיפה מאשר מתל אביב, ומבאר שבע פחות');
  assert.equal(text([60, 40, 50, 20, 10], FIVE), '20 דק׳ יותר מחיפה מאשר מתל אביב, ומבאר שבע ומאילת פחות');
});

test('two from the same area and one far off: the time they share doesn\'t make a place fair', () => {
  const friends = ['תל אביב', 'רמת גן', 'ירושלים'];
  const near = said([45, 45, 10], friends, [0, 2]);
  assert.equal(near.text, '35 דק׳ יותר מתל אביב ומרמת גן מאשר מירושלים');
  assert.equal(near.level, 'fair');
  assert.equal(said([31, 29, 30], friends, [0, 2]).level, 'great');
});

test('two starting points of one name: said once, or told apart by their letters', () => {
  const twins = ['תל אביב', 'תל אביב', 'ירושלים'];
  assert.equal(text([40, 40, 52], twins, [0, 2]), '12 דק׳ יותר מירושלים מאשר מתל אביב');
  assert.equal(text([52, 52, 40], twins, [0, 2]), '12 דק׳ יותר מתל אביב מאשר מירושלים');
  // One drives and one goes by bus.
  assert.equal(text([21, 36, 36], twins, [1, 2]), 'אותו זמן מתל אביב (ב׳) ומירושלים, ומתל אביב (א׳) פחות');
  assert.equal(text([30, 36, 50], twins, [1, 2]), '14 דק׳ יותר מירושלים מאשר מתל אביב (ב׳), ומתל אביב (א׳) פחות');
});

test('many together: "everyone else" rather than a list of addresses', () => {
  assert.equal(text([60, 60, 60, 20], FIVE), 'אותו זמן מכולם, רק מבאר שבע פחות');
  assert.equal(text([60, 60, 60, 20, 10], FIVE), 'אותו זמן מחיפה, מתל אביב ומירושלים, ומהשאר פחות');
  assert.equal(text([24, 24, 24, 24, 20], FIVE, [0, 4]), '4 דק׳ פחות מאילת מאשר מכל השאר');
  assert.equal(text([24, 20, 20, 20], FIVE), '4 דק׳ יותר מחיפה מאשר מכל השאר');
  assert.equal(text([24, 24, 20], THREE, [0, 2]), '4 דק׳ יותר מירושלים ומירוחם מאשר מנטע');
});

test('two of one name who are all there is to compare: by their letters', () => {
  // E.g. two "my location"s passed on: the farthest two, from different places.
  const shared = ['נקודת יציאה ששותפה', 'נקודת יציאה ששותפה', 'נטע'];
  assert.equal(text([38, 38, 26], shared), 'אותו זמן מנקודת יציאה ששותפה (א׳) ומנקודת יציאה ששותפה (ב׳), ומנטע פחות');
});

test('an address says its town without its own comma', () => {
  const addresses = ['דרך השלום 12, באר שבע', 'שדרות הנשיא 101, חיפה', '32.1,34.8'];
  assert.equal(text([60, 60, 20], addresses), 'אותו זמן מדרך השלום 12 באר שבע ומשדרות הנשיא 101 חיפה, ומ32.1,34.8 פחות');
});

test('someone other than the farthest two may travel longest', () => {
  assert.equal(text([40, 58, 60], THREE), '20 דק׳ יותר מנטע מאשר מירושלים');
  assert.equal(text([40, 30, 60], THREE), '30 דק׳ יותר מנטע מאשר מירוחם');
});

/** Every sentence, checked against the minutes shown beside it. */
test('what the line says is true of everyone it names, by the minutes the card shows', () => {
  const minutes = [20, 39.6, 40, 40.5, 41.4, 42, 60, 61];
  const pairs = [[0, 1], [0, 2], [1, 2], [2, 3]];
  const names = FIVE.slice(0, 4);
  for (let n = 0; n < minutes.length ** 4; n++) {
    const times = [0, 1, 2, 3].map((k) => minutes[Math.floor(n / minutes.length ** k) % minutes.length]);
    const shown = times.map(Math.round);
    for (const pair of pairs) {
      const line = text(times, names, pair);
      const about = `${shown} ${pair}: ${line}`;
      const [main, less = ''] = line.split(/, ו(?=[^,]*פחות$)|, רק /);
      const at = (part) => shown.filter((_, i) => part.includes(`מ${names[i]}`));
      // Whoever isn't named: "כולם", "השאר".
      const others = (part) => shown.filter((_, i) => !part.includes(`מ${names[i]}`));
      const fewer = less.startsWith('מהשאר') ? others(main) : at(less);
      const same = /^אותו זמן/.test(main) && (/כולם/.test(main) ? others(less) : at(main));
      if (same) {
        assert.ok(Math.max(...same) - Math.min(...same) <= 1, about);
        if (fewer.length) assert.ok(Math.max(...fewer) < Math.min(...same), about);
        continue;
      }
      const [first, second] = main.split(' מאשר ');
      const than = second === 'מכל השאר' ? others(first) : at(second);
      const [long, short] = / יותר /.test(first) ? [at(first), than] : [than, at(first)];
      const difference = Number(first.match(/^\d+/)[0]);
      for (const l of long) for (const t of short) assert.equal(l - t, difference, about);
      if (fewer.length) assert.ok(Math.max(...fewer) < Math.min(...short), about);
    }
  }
});
