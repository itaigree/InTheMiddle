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

test('"less" is only said of those who do travel less', () => {
  assert.equal(text([60, 60, 60], THREE), 'אותו זמן נסיעה לכולם');
  assert.equal(text([60, 60.5, 59.8], THREE), 'אותו זמן נסיעה לכולם');
  assert.equal(text([60, 60, 60, 20], FIVE.slice(0, 4)), 'אותו זמן מחיפה, מתל אביב ומירושלים, ומבאר שבע פחות');
  assert.equal(text([60, 40, 40], THREE), '20 דק׳ יותר מירושלים מאשר מירוחם, ומנטע פחות');
  assert.equal(text([60, 60, 40, 40, 20], FIVE), 'אותו זמן מחיפה ומתל אביב, ומהשאר פחות');
});

test('two from the same area and one far off: the time they share doesn\'t make a place fair', () => {
  const friends = ['תל אביב', 'רמת גן', 'ירושלים'];
  const near = said([45, 45, 10], friends, [0, 2]);
  assert.equal(near.text, '35 דק׳ יותר מתל אביב ומרמת גן מאשר מירושלים');
  assert.equal(near.level, 'fair');
  assert.equal(said([31, 29, 30], friends, [0, 2]).level, 'great');
});

test('someone other than the farthest two may travel longest', () => {
  assert.equal(text([40, 42, 60], THREE), '20 דק׳ יותר מנטע מאשר מירושלים, ומירוחם פחות');
});
