import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchDay, routeCodes } from '../src/match.js';
import { changedFields } from '../src/mfb-api.js';

const E = (FlightID, Route, TotalFlightTime) => ({ FlightID, Route, TotalFlightTime });
const L = (id, route, air, block) => ({ id, route, air, block });
const pairs = (entries, logs) => Object.fromEntries(matchDay(entries, logs).matches.map((m) => [m.entry.FlightID, m.ids.join('+')]));

test('route codes ignore the K prefix, repeats and spacing', () => {
  assert.deepEqual(routeCodes('KPAO  PAO SQL KSQL O69 '), ['PAO', 'SQL', 'O69']);
});
test('one entry can cover several logs, and logs can split between entries', () => {
  const logs = [L('a', 'KHAF', 1.55, 1.71), L('b', 'KHAF', 0.28, 0.39), L('c', 'KHAF KMRY', 0.22, 0.42), L('d', 'KMRY KPAO', 0.75, 0.93)];
  assert.deepEqual(pairs([E(1, 'KHAF', 2), E(2, 'KHAF', 0.5), E(3, 'KHAF KMRY KPAO', 1.5)], logs), { 1: 'a', 2: 'b', 3: 'c+d' });
});
test('of two identical entries only one gets the log', () => {
  assert.deepEqual(pairs([E(1, 'KPAO O69', 0.75), E(2, 'KPAO O69', 0.75)], [L('a', 'KPAO O69', 0.57, 0.74)]), { 1: 'a' });
});
test('a lone entry may miss a stop or have a route typo, but not a different flight', () => {
  assert.deepEqual(pairs([E(1, 'KPAO', 1.3)], [L('a', 'KPAO KLVK KPAO', 1.03, 1.24)]), { 1: 'a' });
  assert.deepEqual(pairs([E(1, 'KPAO O22O27', 2.67)], [L('a', 'KPAO O22', 1.03, 1.2), L('b', 'O22 O27', 1.35, 1.46)]), { 1: 'a+b' });
  assert.deepEqual(pairs([E(1, 'KPAO KSQL', 1.3)], [L('a', 'KPAO KLVK KPAO', 1.03, 1.24)]), {});
  assert.deepEqual(pairs([E(1, 'KPAO KMRY', 0.4), E(2, 'KMRY KPAO', 3)], [L('a', 'KPAO KMRY', 0.3, 0.5), L('b', 'KMRY KPAO', 0.3, 0.5)]), { 1: 'a' });
});
test('changedFields ignores only tidied whitespace and property record numbers', () => {
  assert.deepEqual(changedFields({ Route: 'A B ', Comment: 'x\ny', PIC: 1 }, { Route: 'A B', Comment: 'x\r\ny', PIC: 1 }), []);
  const prop = (PropID, TextValue) => ({ CustomProperties: [{ PropID, PropTypeID: 267, TextValue }] });
  assert.deepEqual(changedFields(prop(1, 'ILS'), prop(2, 'ILS')), []);
  assert.deepEqual(changedFields(prop(1, 'ILS'), prop(1, 'VOR')), ['CustomProperties']);
  assert.deepEqual(changedFields({ Route: 'A B', PIC: 1 }, { Route: 'A C' }), ['Route', 'PIC']);
});
