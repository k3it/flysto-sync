import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toLeg, filterByTail, buildDays, isNightLanding, toTenths } from '../src/logbook.js';
import { toCsv, COLUMNS } from '../src/myflightbook.js';
import { parseCsv, buildAirportIndex } from '../src/airports.js';

// Small airport index in OurAirports CSV form (Bay Area, Pacific time).
const airports = buildAirportIndex(parseCsv(
  'ident,name,latitude_deg,longitude_deg,icao_code,gps_code,local_code,iata_code\n' +
  'KPAO,Palo Alto,37.4611,-122.1150,KPAO,KPAO,PAO,PAO\n' +
  'KHAF,Half Moon Bay,37.5134,-122.5010,KHAF,KHAF,HAF,HAF\n' +
  'KSQL,San Carlos,37.5119,-122.2495,KSQL,KSQL,SQL,SQL\n' +
  'KMRY,Monterey,36.5870,-121.8430,KMRY,KMRY,MRY,MRY\n',
));

const P = (name, value) => ({ name, value });
const log = ({ id, from, to, off, tkof, ldg, on, landings, tail = 'N123AB' }) => ({
  id, url: `https://www.flysto.net/logs/${id}`, aircraft: tail, from, to,
  parameters: [P('Brakes off', off), P('Takeoff time', tkof), P('Landing time', ldg), P('Brakes on', on)],
  takeoffs: [{ time: tkof, airport: from }],
  approaches: landings.map(([time, airport, type]) => ({
    time, type: 'Landing', airport, parameters: [P('Type', type)],
  })),
});

const logs = [
  // Day 1 (Oct 12 local): PAO -> HAF (T&G at SQL on the way), HAF -> PAO. All < 50 nm.
  log({ id: 'a1', from: 'KPAO', to: 'KHAF', off: '2026-10-12T17:00:00Z', tkof: '2026-10-12T17:10:00Z',
    ldg: '2026-10-12T17:40:00Z', on: '2026-10-12T17:45:00Z',
    landings: [['2026-10-12T17:20:00Z', 'KSQL', 'Touch-and-Go'], ['2026-10-12T17:40:00Z', 'KHAF', 'Full-Stop']] }),
  log({ id: 'a2', from: 'KHAF', to: 'KPAO', off: '2026-10-12T18:30:00Z', tkof: '2026-10-12T18:35:00Z',
    ldg: '2026-10-12T18:55:00Z', on: '2026-10-12T19:00:00Z',
    landings: [['2026-10-12T18:55:00Z', 'KPAO', 'Full-Stop']] }),
  // Day 2 (Oct 13 local, evening): PAO -> MRY (> 50 nm) -> PAO; the return is at night.
  // 22:30Z = 15:30 PDT. Return lands 04:30Z Oct 14 = 21:30 PDT Oct 13 (same local day).
  log({ id: 'b1', from: 'KPAO', to: 'KMRY', off: '2026-10-13T22:30:00Z', tkof: '2026-10-13T22:40:00Z',
    ldg: '2026-10-13T23:30:00Z', on: '2026-10-13T23:36:00Z',
    landings: [['2026-10-13T23:30:00Z', 'KMRY', 'Full-Stop']] }),
  log({ id: 'b2', from: 'KMRY', to: 'KPAO', off: '2026-10-14T03:30:00Z', tkof: '2026-10-14T03:40:00Z',
    ldg: '2026-10-14T04:24:00Z', on: '2026-10-14T04:30:00Z',
    landings: [['2026-10-14T04:24:00Z', 'KPAO', 'Full-Stop']] }),
  // Another aircraft: must be ignored.
  log({ id: 'z9', tail: 'N999ZZ', from: 'KPAO', to: 'KSQL', off: '2026-10-12T20:00:00Z',
    tkof: '2026-10-12T20:05:00Z', ldg: '2026-10-12T20:15:00Z', on: '2026-10-12T20:20:00Z',
    landings: [['2026-10-12T20:15:00Z', 'KSQL', 'Full-Stop']] }),
];

const days = buildDays(filterByTail(logs, 'N123AB').map(toLeg), { airports, fallbackTz: 'America/Los_Angeles' });

test('merges legs by local date and ignores other aircraft', () => {
  assert.deepEqual(days.map((d) => [d.date, d.logIds]), [
    ['2026-10-12', ['a1', 'a2']],
    ['2026-10-13', ['b1', 'b2']], // b2 is Oct 14 in UTC but Oct 13 locally
  ]);
});

test('route lists every airport including touch-and-go stops', () => {
  assert.equal(days[0].route, 'KPAO KSQL KHAF KPAO');
  assert.equal(days[1].route, 'KPAO KMRY KPAO');
});

test('block time totals and landing counts', () => {
  assert.equal(days[0].total, 1.3); // 45 + 30 min = 1.25 h -> nearest tenth
  assert.equal(days[0].landings, 3);
  assert.equal(days[0].fsDay, 2);
  assert.equal(days[0].fsNight, 0);
});

test('cross-country: whole day counts only if a landing is >= 50 nm from origin', () => {
  assert.equal(days[0].xc, 0);
  assert.equal(days[1].xc, days[1].total);
  assert.ok(days[1].maxNm >= 50);
});

test('night time and night full-stop landing', () => {
  // Sunset at PAO on Oct 13 is ~18:40 PDT; civil twilight ends ~19:05 PDT.
  // The 20:30-21:30 PDT leg is entirely night; the 15:30-16:36 leg is day.
  assert.equal(days[1].night, 1);
  assert.equal(days[1].fsNight, 1);
  assert.equal(days[1].fsDay, 1);
});

test('night landing rule is 1 hour after sunset', () => {
  const pao = airports.lookup('KPAO');
  assert.equal(isNightLanding(new Date('2026-10-14T02:00:00Z'), pao), false); // 19:00 PDT, < sunset + 1h
  assert.equal(isNightLanding(new Date('2026-10-14T03:00:00Z'), pao), true); // 20:00 PDT
});

test('rounding to tenths', () => {
  assert.equal(toTenths(104.4), 1.7); // 1.74 h
  assert.equal(toTenths(104.4, 'up'), 1.8);
  assert.equal(toTenths(102, 'up'), 1.7); // exactly 1.7 stays 1.7
});

test('airport lookup accepts FAA codes without K', () => {
  assert.equal(airports.lookup('PAO').ident, 'KPAO');
});

test('CSV uses the MyFlightBook template header and M/d/yyyy dates', () => {
  const rows = parseCsv(toCsv(days, 'N123AB').trim());
  assert.deepEqual(rows[0], COLUMNS);
  const r = Object.fromEntries(COLUMNS.map((c, i) => [c, rows[2][i]]));
  assert.equal(r['Date'], '10/13/2026');
  assert.equal(r['Tail Number'], 'N123AB');
  assert.equal(r['Total Flight Time'], r['PIC']);
  assert.equal(r['X-Country'], r['Total Flight Time']);
  assert.match(r['Comments'], /flysto\.net\/logs\/b1 .*b2/);
});

test('LOG_PIC=no leaves PIC empty', () => {
  const [day] = buildDays(filterByTail(logs, 'N123AB').map(toLeg), { airports, logPic: false });
  assert.equal(day.pic, 0);
  assert.ok(day.total > 0);
});
