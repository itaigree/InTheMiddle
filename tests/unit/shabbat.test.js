import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closedOnShabbat, intervalsFromGoogle, intervalsFromOsm, openFromOsm } from '../../site/js/core/shabbat.js';

const osm = (text) => closedOnShabbat(intervalsFromOsm(text));

test('OSM opening hours: closed on Shabbat or not', () => {
  assert.equal(osm('Su-Th 07:00-23:00; Fr 07:00-14:00; Sa off'), true);
  assert.equal(osm('Su-Th 08:00-22:00; Fr 08:00-15:00'), true); // Saturday not listed = closed
  assert.equal(osm('Su-Th 08:00-22:00; Fr 08:00-15:00; Sa 20:00-24:00'), true); // opens after Shabbat
  assert.equal(osm('Mo-Su 08:00-22:00'), false);
  assert.equal(osm('Su-Th 08:00-23:00; Fr-Sa 09:00-01:00'), false);
  assert.equal(osm('Fr 18:00-02:00'), false); // Friday night
  assert.equal(osm('Su-Fr 08:00-20:00; PH off'), false); // Friday evening
  assert.equal(osm('24/7'), false);
  assert.equal(osm('Mo-Fr 08:00-17:00; Sa 09:00-13:00'), false);
  assert.equal(osm('Mo-Fr 08:00-17:00, PH off'), true);
});

test('OSM opening hours that are not understood are unknown, not guessed', () => {
  for (const text of [
    undefined,
    '',
    'Fr 08:00-sunset',
    'Jan-Mar Mo-Fr 08:00-17:00',
    '"by appointment"',
    'Mo-Fr',
    'Su-Th 08:00-22:00\nFr 08:00-14:00', // a line break inside a rule
    'Mo-Fr 08:00-17:00\r\nSa 09:00-13:00',
  ]) {
    assert.equal(osm(text), null, String(text));
  }
});

test('Google opening hours: closed on Shabbat or not', () => {
  const period = (d1, h1, d2, h2) => ({ open: { day: d1, hour: h1, minute: 0 }, close: { day: d2, hour: h2, minute: 0 } });
  const weekdays = [0, 1, 2, 3, 4].map((d) => period(d, 8, d, 22));
  assert.equal(closedOnShabbat(intervalsFromGoogle({ periods: [...weekdays, period(5, 8, 5, 14)] })), true);
  assert.equal(closedOnShabbat(intervalsFromGoogle({ periods: [...weekdays, period(6, 20, 0, 1)] })), true); // Saturday night into Sunday
  assert.equal(closedOnShabbat(intervalsFromGoogle({ periods: [...weekdays, period(6, 10, 6, 18)] })), false);
  assert.equal(closedOnShabbat(intervalsFromGoogle({ periods: [{ open: { day: 0, hour: 0, minute: 0 } }] })), false); // 24/7
  assert.equal(closedOnShabbat(intervalsFromGoogle(undefined)), null);
});

test('OSM opening hours: open ends, additional rules and other forms are never a wrong "closed"', () => {
  assert.equal(osm('Su-Th 08:00-22:00; Fr 08:00-18:00+'), null); // may close later, into Shabbat
  assert.equal(osm('Su-Th 12:00-24:00+; Fr 10:00-15:00; Sa 20:00-24:00+'), true); // open ends away from Shabbat
  assert.equal(osm('Su-Fr 08:00-23:00, Fr 08:00-14:00'), false); // ", " adds to Friday, doesn't replace it
  assert.equal(osm('Mo-Fr 08:00-17:00, Fr 08:00-13:00'), true);
  assert.equal(osm('Mo 02:00-06:45; PH open || Su-Tu,Tu-Sa 08:00-00:00'), null); // fallback rules
  assert.equal(osm('We 24:00-19:15'), null); // not a valid time
  assert.equal(osm('off'), null); // never open: says nothing about Shabbat
  assert.equal(osm('Sa off'), null);
});

test('Google opening hours with missing times are unknown', () => {
  const g = (periods) => closedOnShabbat(intervalsFromGoogle({ periods }));
  assert.equal(g([{ open: { day: 5, hour: 8, minute: 0 }, close: { day: 6, minute: 0 } }]), null); // close.hour missing
  assert.equal(g([{ close: { day: 5, hour: 14, minute: 0 } }]), null); // no usable period
});

test('OSM opening hours: open at a moment, on Israel\'s clock', () => {
  // November: Israel is UTC+2.
  const at = (iso) => new Date(iso);
  const usual = 'Su-Th 08:00-22:00; Fr 08:00-14:00';
  assert.equal(openFromOsm(usual, at('2026-11-25T08:00:00Z')), true); // Wednesday 10:00
  assert.equal(openFromOsm(usual, at('2026-11-25T19:59:00Z')), true); // Wednesday 21:59
  assert.equal(openFromOsm(usual, at('2026-11-25T20:00:00Z')), false); // Wednesday 22:00
  assert.equal(openFromOsm(usual, at('2026-11-27T13:00:00Z')), false); // Friday 15:00
  assert.equal(openFromOsm(usual, at('2026-11-28T10:00:00Z')), false); // Saturday: not listed
  // Saturday night past midnight, into the next week.
  assert.equal(openFromOsm('Su-Th 08:00-23:00; Fr-Sa 09:00-01:00', at('2026-11-28T22:30:00Z')), true); // Sunday 00:30
  assert.equal(openFromOsm('24/7', at('2026-11-28T03:00:00Z')), true);
  assert.equal(openFromOsm('Mo-Su 08:00-22:00; PH off', at('2026-11-25T08:00:00Z')), true); // holidays aren't known
});

test('OSM opening hours: past an open end, or not understood, is unknown', () => {
  const at = (iso) => new Date(iso);
  assert.equal(openFromOsm('Mo-Su 10:00-14:00+', at('2026-11-25T14:00:00Z')), null); // 16:00, may still be open
  assert.equal(openFromOsm('Mo-Su 10:00-14:00+', at('2026-11-25T10:00:00Z')), true); // 12:00
  assert.equal(openFromOsm('Mo-Su 10:00-14:00+', at('2026-11-25T06:00:00Z')), false); // 08:00, before it opens
  for (const text of [undefined, '', 'Jan-Mar Mo-Fr 08:00-17:00', 'off', 'Mo-Fr 08:00-17:00 || "by appointment"']) {
    assert.equal(openFromOsm(text, at('2026-11-25T08:00:00Z')), null, String(text));
  }
});

test('OSM opening hours: "off" after a comma closes the day, and hours alone after named days are more hours', () => {
  const at = (day, time) => new Date(`2027-01-${day}T${time}:00+02:00`); // the 10th is a Sunday
  assert.equal(osm('Mo-Su 10:00-22:00, Sa off'), false); // Friday evening
  assert.equal(openFromOsm('Mo-Su 10:00-22:00, Sa off', at(16, '12:00')), false);
  assert.equal(openFromOsm('Mo-Su 10:00-22:00, Sa off', at(13, '12:00')), true);
  assert.equal(osm('Mo-Su 10:00-22:00, Fr,Sa off'), true);
  for (const text of ['Su-Th 09:00-13:00; 16:00-19:00', 'Su-Th 09:00-13:00; 16:00-19:00; Fr 09:00-13:00']) {
    assert.equal(openFromOsm(text, at(11, '10:00')), true, text);
    assert.equal(openFromOsm(text, at(11, '14:00')), false, text);
    assert.equal(openFromOsm(text, at(11, '17:00')), true, text);
  }
  // Without named days before it, the later rule is the one that counts.
  assert.equal(openFromOsm('09:00-13:00; 16:00-19:00', at(11, '10:00')), false);
});
