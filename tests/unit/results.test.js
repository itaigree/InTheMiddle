import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupFairnessText } from '../../site/js/ui/results.js';
import { groupTimes } from '../../site/js/core/ranking.js';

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
  assert.equal(text([60, 40, 40.5, 20], FIVE), '20 דק׳ יותר מחיפה מאשר מתל אביב ומירושלים, ומבאר שבע פחות');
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

test('someone other than the farthest two may travel longest', () => {
  assert.equal(text([40, 58, 60], THREE), '20 דק׳ יותר מנטע מאשר מירושלים');
  assert.equal(text([40, 30, 60], THREE), '30 דק׳ יותר מנטע מאשר מירוחם');
});

/** Every sentence, checked against the times it's about. */
test('what the line says is true of everyone it names', () => {
  const minutes = [20, 40, 40.5, 41.2, 50, 60];
  const pairs = [[0, 1], [0, 2], [1, 2], [2, 3]];
  for (let n = 0; n < minutes.length ** 4; n++) {
    const times = [0, 1, 2, 3].map((k) => minutes[Math.floor(n / minutes.length ** k) % minutes.length]);
    for (const pair of pairs) {
      const line = text(times, FIVE.slice(0, 4), pair);
      const at = (part) => times.filter((_, i) => part.includes(`מ${FIVE[i]}`));
      const about = `${times} ${pair}: ${line}`;
      const [main, less] = line.split(/, ו(?=[^,]*פחות$)|, רק /);
      const named = at(main);
      if (less) assert.ok(Math.max(...(less === 'מהשאר פחות' ? times.filter((t) => !named.includes(t)) : at(less))) < Math.min(...(named.length ? named : times.filter((t) => !at(less).includes(t)))), about);
      const [more, fewer] = main.split(' מאשר ');
      if (fewer && fewer !== 'מכל השאר' && / יותר /.test(more)) assert.ok(Math.min(...at(more)) > Math.max(...at(fewer)), about);
    }
  }
});
