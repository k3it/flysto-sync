#!/usr/bin/env node
// flysto-sync: send FlySto flights for one aircraft to MyFlightBook, as pending flights or a CSV import file.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import readline from 'node:readline/promises';
import { fetchLogs, downloadLogFile, DEFAULT_BASE_URL } from './flysto.js';
import { loadAirports } from './airports.js';
import { toLeg, filterByTail, buildDays } from './logbook.js';
import { toCsv } from './myflightbook.js';
import { dayTelemetry } from './telemetry.js';
import { matchDay } from './match.js';
import { MfbClient, authorizeUrl, codeFromCallback, logsAlreadyPending, linkedLogIds, DEFAULT_MFB_URL } from './mfb-api.js';
import { loadState, saveState, markExported, lastExportedDate } from './state.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const LOOKBACK_DAYS = 14; // --upload re-checks this far back, to catch logs that reached FlySto late

const USAGE = `Usage: flysto-sync --login
       flysto-sync --upload [--from YYYY-MM-DD] [options]
       flysto-sync --add-tracks [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--dry-run]
       flysto-sync --from YYYY-MM-DD [options]

Options:
  --login            Connect to your MyFlightBook account (once).
  --upload           Send flights to MyFlightBook as pending flights instead of writing a CSV.
  --add-tracks       Add GPS tracks to this aircraft's flights already in your MyFlightBook logbook
                     that have no track. Without dates, checks all of them.
  --no-telemetry     With --upload, leave out the GPS track.
  --from DATE        First flight date to export (local date at departure airport).
                     Required, except with --upload (default: ${LOOKBACK_DAYS} days before the last exported flight).
  --to DATE          Last flight date to export (default: today, or yesterday with --upload
                     so a day that is still being flown isn't sent half finished).
  --out FILE         CSV output path (default: out/myflightbook-<from>_<to>.csv).
  --dry-run          Show what would be exported; write and send nothing.
  --force            Re-export days that contain already-exported FlySto logs.
  --time block|air   Flight time from brakes off/on (block, default) or takeoff/landing (air).
  --dump FILE        Save the raw FlySto API response as JSON.
  --input FILE       Use a saved --dump file instead of calling the API.
  -h, --help         Show this help.

Environment (.env): FLYSTO_API_TOKEN (required), TAIL_NUMBER (required, the aircraft to sync),
  LOG_PIC (yes, default, or no), XC_MIN_NM (default 50), TIME_BASIS, ROUNDING, LOCAL_TZ (fallback timezone), STATE_FILE,
  MFB_CLIENT_ID and MFB_CLIENT_SECRET (required for --login and --upload), MFB_TOKEN_FILE.`;

const isoDate = (s, name) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '') || Number.isNaN(new Date(s).getTime())) {
    throw new Error(`--${name} must be a date in YYYY-MM-DD format`);
  }
  return s;
};
const shiftDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const today = () => new Intl.DateTimeFormat('en-CA').format(new Date());

const tailNumber = () => {
  const tail = (process.env.TAIL_NUMBER || '').trim().toUpperCase();
  if (!tail) throw new Error('TAIL_NUMBER is not set (put your aircraft\'s registration in .env)');
  return tail;
};

const mfbClient = () => new MfbClient({
  clientId: process.env.MFB_CLIENT_ID,
  clientSecret: process.env.MFB_CLIENT_SECRET,
  baseUrl: process.env.MFB_BASE_URL || DEFAULT_MFB_URL,
  tokenFile: process.env.MFB_TOKEN_FILE || path.join(ROOT, '.mfb-token.json'),
});

/** Log file download that remembers files, since legs often share one. */
const downloader = () => {
  const cache = new Map();
  return (fileId) => {
    if (!cache.has(fileId)) {
      cache.set(fileId, downloadLogFile({
        token: process.env.FLYSTO_API_TOKEN, baseUrl: process.env.FLYSTO_BASE_URL || DEFAULT_BASE_URL, fileId,
      }));
    }
    return cache.get(fileId);
  };
};

/** Pair flights with FlySto log IDs: by the links in the comment, else by date, route and time. */
function findLogs(flights, all, logs, { tail, airports }) {
  const legs = new Map(filterByTail(logs, tail).map((l) => [l.id, toLeg(l)]));
  const linked = new Set(all.flatMap(linkedLogIds));
  const byDate = new Map();
  for (const leg of legs.values()) {
    if (linked.has(leg.id)) continue;
    const [day] = buildDays([leg], { airports, fallbackTz: process.env.LOCAL_TZ });
    if (!day) continue;
    if (!byDate.has(day.date)) byDate.set(day.date, []);
    const { airMin, blockMin } = leg;
    byDate.get(day.date).push({
      id: leg.id, route: day.route, start: day.legs[0].start, air: (airMin ?? blockMin ?? 0) / 60, block: (blockMin ?? airMin ?? 0) / 60,
    });
  }
  const found = new Map();
  for (const f of flights) if (linkedLogIds(f).length) found.set(f, { ids: linkedLogIds(f) });
  const unlinked = flights.filter((f) => !found.has(f));
  for (const date of new Set(unlinked.map((f) => f.Date))) {
    const dayLogs = (byDate.get(date.slice(0, 10)) || []).sort((x, y) => x.start - y.start);
    const r = matchDay(unlinked.filter((f) => f.Date === date), dayLogs);
    for (const m of r.matches) found.set(m.entry, { ids: m.ids, note: ` (matched by ${m.how})` });
    for (const u of r.unmatched) found.set(u.entry, { why: u.why });
  }
  for (const m of found.values()) {
    if (m.ids?.some((id) => !legs.has(id))) m.why = 'a linked log is no longer in FlySto';
    else if (m.ids) m.legs = m.ids.map((id) => legs.get(id)).sort((x, y) => (x.blockStart || x.takeoff) - (y.blockStart || y.takeoff));
  }
  return found;
}

/** Add tracks to saved MyFlightBook flights for the aircraft. */
async function addTracks({ from, to, dryRun }) {
  const client = mfbClient();
  const tail = tailNumber();
  const dateOf = (f) => f.Date.slice(0, 10);
  const all = await client.allFlights();
  const flights = filterByTail(all.map((f) => ({ f, aircraft: f.TailNumDisplay })), tail).map((x) => x.f)
    .filter((f) => (!from || dateOf(f) >= from) && (!to || dateOf(f) <= to))
    .sort((a, b) => a.Date.localeCompare(b.Date) || a.FlightID - b.FlightID);
  if (!flights.length) { console.log(`No ${tail} flights found.`); return; }

  const [logs, airports] = await Promise.all([
    fetchLogs({
      token: process.env.FLYSTO_API_TOKEN, baseUrl: process.env.FLYSTO_BASE_URL || DEFAULT_BASE_URL,
      fromDate: shiftDays(dateOf(flights[0]), -1), toDate: shiftDays(dateOf(flights.at(-1)), 2),
    }),
    loadAirports({ log: (m) => console.error(m) }),
  ]);
  const found = findLogs(flights, all, logs, { tail, airports });

  if (!dryRun) {
    const backup = path.join(ROOT, 'out', `mfb-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.writeFileSync(backup, JSON.stringify(all, null, 2) + '\n', { mode: 0o600 });
    console.log(`Logbook saved to ${backup} before making changes.\n`);
  }

  const download = downloader();
  const prepare = async (f) => {
    const m = found.get(f);
    if (f.CFISignatureState) return { skip: 'it is signed' };
    if (m.why) return { skip: m.why };
    if (await client.trackPoints(f.FlightID)) return { had: true };
    return dayTelemetry({ legs: m.legs }, download);
  };
  const count = { added: 0, had: 0, skipped: 0 };
  // Look up and download 4 flights at a time; save them one by one.
  for (let i = 0; i < flights.length; i += 4) {
    const batch = flights.slice(i, i + 4);
    const ready = await Promise.all(batch.map(prepare));
    for (const [k, f] of batch.entries()) {
      const t = ready[k];
      const label = `${dateOf(f)}  ${f.Route}`;
      for (const w of t.warnings || []) console.log(`            ! ${w}`);
      if (t.had) { count.had++; console.log(`${label}: already has a track`); continue; }
      if (t.skip || !t.gpx) { count.skipped++; console.log(`${label}: skipped, ${t.skip || 'no usable track'}`); continue; }
      if (!dryRun) await client.addTrack(f, t.gpx); // throws, stopping the run, if anything looks wrong
      count.added++;
      console.log(`${label}: ${dryRun ? 'would add' : 'added'} ${t.points} GPS points${found.get(f).note || ''}`);
    }
  }
  console.log(`\n${count.added} ${dryRun ? 'to add' : 'added'}, ${count.had} already had a track, ${count.skipped} skipped.${dryRun ? ' Dry run: nothing changed.' : ''}`);
}

async function login() {
  const tail = tailNumber();
  const client = mfbClient();
  const { url, state } = authorizeUrl({ clientId: client.clientId, baseUrl: client.baseUrl });
  console.log(`1. Open this address and approve access:\n\n${url}\n`);
  console.log('2. Your browser will then say it cannot open a localhost page. That is expected.');
  console.log('   Copy the full address of that page and paste it here within 5 minutes.\n');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    await client.login(codeFromCallback(await rl.question('Address: '), state));
  } finally { rl.close(); }
  console.log(`\nConnected. ${(await client.findAircraft(tail)).TailNumber} found in your MyFlightBook aircraft.`);
}

/** Send days to MyFlightBook's pending list, recording each one as soon as it is accepted. */
async function upload(days, { tail, state, stateFile, log }) {
  const client = mfbClient();
  const aircraft = await client.findAircraft(tail);
  let pending = await client.pendingFlights();
  let sent = 0;
  for (const day of days) {
    const there = logsAlreadyPending(day, pending);
    if (there.length && there.length < day.legs.length) {
      log(`skip ${day.date}: an incomplete version is already pending; delete it in MyFlightBook and re-run`);
      process.exitCode = 1;
      continue;
    }
    if (there.length) log(`skip ${day.date}: already pending in MyFlightBook`);
    else { pending = await client.createPending(day, aircraft); sent++; }
    markExported(state, day, 'myflightbook-pending');
    saveState(stateFile, state);
  }
  console.log(`\nSent ${sent} day(s) to MyFlightBook. Review and approve them at ${new URL('/logbook/mvc/flightedit/pending', client.baseUrl)}`);
}

async function main() {
  for (const f of [path.join(process.cwd(), '.env'), path.join(ROOT, '.env')]) {
    if (fs.existsSync(f)) { process.loadEnvFile(f); break; }
  }

  const { values: opt } = parseArgs({
    options: {
      from: { type: 'string' }, to: { type: 'string' }, out: { type: 'string' },
      'dry-run': { type: 'boolean' }, force: { type: 'boolean' }, time: { type: 'string' },
      dump: { type: 'string' }, input: { type: 'string' }, help: { type: 'boolean', short: 'h' },
      login: { type: 'boolean' }, upload: { type: 'boolean' }, 'add-tracks': { type: 'boolean' }, 'no-telemetry': { type: 'boolean' },
    },
  });
  if (opt.help) { console.log(USAGE); return; }
  if (opt.login) { await login(); return; }
  if (opt['add-tracks']) {
    if (opt.upload || opt.out || opt.input || opt.force) throw new Error('--add-tracks only combines with --from, --to and --dry-run');
    if (opt.from) isoDate(opt.from, 'from');
    if (opt.to) isoDate(opt.to, 'to');
    await addTracks({ from: opt.from, to: opt.to, dryRun: opt['dry-run'] });
    return;
  }
  if (opt.upload && opt.out) throw new Error('--out writes a CSV and cannot be combined with --upload');
  const stateFile = process.env.STATE_FILE || path.join(ROOT, '.flysto-sync-state.json');
  const state = loadState(stateFile);
  if (opt.upload && !opt.from) {
    const last = lastExportedDate(state);
    if (!last) throw new Error('Nothing exported yet, so there is no date to continue from; add --from YYYY-MM-DD');
    opt.from = shiftDays(last, -LOOKBACK_DAYS);
  }
  if (!opt.from) { console.error(USAGE); process.exitCode = 2; return; }

  const from = isoDate(opt.from, 'from');
  const to = opt.to ? isoDate(opt.to, 'to') : opt.upload ? shiftDays(today(), -1) : today();
  if (to < from) throw new Error('--to is before --from');
  const tail = tailNumber();
  const timeBasis = opt.time || process.env.TIME_BASIS || 'block';
  if (!['block', 'air'].includes(timeBasis)) throw new Error('--time must be "block" or "air"');
  const xcMinNm = Number(process.env.XC_MIN_NM || 50);
  const rounding = process.env.ROUNDING || 'nearest';
  if (!['nearest', 'up'].includes(rounding)) throw new Error('ROUNDING must be "nearest" or "up"');
  const logPic = (process.env.LOG_PIC || 'yes').toLowerCase();
  if (!['yes', 'no'].includes(logPic)) throw new Error('LOG_PIC must be "yes" or "no"');
  const log = (m) => console.error(m);

  // 1. Fetch logs. Query a day wider on each side: the API's date boundary may be UTC,
  //    while we bucket flights by local date at the departure airport.
  let logs;
  if (opt.input) {
    logs = JSON.parse(fs.readFileSync(opt.input, 'utf8'));
    logs = Array.isArray(logs) ? logs : logs.logs;
    log(`Loaded ${logs.length} logs from ${opt.input}`);
  } else {
    log(`Fetching FlySto logs ${from} .. ${to} ...`);
    logs = await fetchLogs({
      token: process.env.FLYSTO_API_TOKEN,
      baseUrl: process.env.FLYSTO_BASE_URL || DEFAULT_BASE_URL,
      fromDate: shiftDays(from, -1),
      toDate: shiftDays(to, 1),
      log,
    });
  }
  if (opt.dump) { fs.writeFileSync(opt.dump, JSON.stringify(logs, null, 2)); log(`Raw logs saved to ${opt.dump}`); }

  const mine = filterByTail(logs, tail);
  if (!mine.length) {
    const tails = [...new Set(logs.map((l) => l.aircraft).filter(Boolean))];
    log(`No ${tail} logs found${tails.length ? ` (aircraft seen: ${tails.join(', ')})` : ''}.`);
    return;
  }

  // 2. Merge same-day legs and compute totals.
  const airports = await loadAirports({ log });
  const days = buildDays(mine.map(toLeg), { airports, timeBasis, xcMinNm, rounding, logPic: logPic === 'yes', fallbackTz: process.env.LOCAL_TZ })
    .filter((d) => d.date >= from && d.date <= to);

  // 3. Skip days already exported (a partial day would otherwise become a duplicate row).
  const toExport = [];
  for (const day of days) {
    const done = day.logIds.filter((id) => state.exported[id]);
    if (done.length && !opt.force) {
      const fresh = day.logIds.length - done.length;
      log(`skip ${day.date}: already exported${fresh ? ` (${fresh} new leg(s) found; delete that day in MyFlightBook and re-run with --force)` : ''}`);
      continue;
    }
    toExport.push(day);
  }

  // 4. Report.
  console.log(`\n${tail}: ${toExport.length} day(s) to export (time basis: ${timeBasis}, XC >= ${xcMinNm} nm)\n`);
  console.log('Date        Legs  Total  Night  XC     Ldg  FS-D FS-N  MaxNm  Route');
  for (const d of toExport) {
    console.log(
      `${d.date}  ${String(d.legs.length).padStart(4)}  ${d.total.toFixed(1).padStart(5)}  ${d.night.toFixed(1).padStart(5)}  ` +
      `${d.xc.toFixed(1).padStart(5)}  ${String(d.landings).padStart(3)}  ${String(d.fsDay).padStart(4)} ${String(d.fsNight).padStart(4)}  ` +
      `${String(d.maxNm).padStart(5)}  ${d.route}`,
    );
    for (const w of d.warnings) console.log(`            ! ${w}`);
  }
  if (!toExport.length) return;

  // Get every track before sending anything, so a download failure can't leave a flight sent without one.
  if (opt.upload && !opt['no-telemetry']) {
    const download = downloader();
    console.log('');
    for (const d of toExport) {
      const t = await dayTelemetry(d, download);
      d.gpx = t.gpx;
      console.log(`${d.date}  track: ${t.points ? `${t.points} GPS points` : 'none'}`);
      for (const w of t.warnings) console.log(`            ! ${w}`);
    }
  }
  if (opt['dry-run']) { console.log('\nDry run: nothing written or sent.'); return; }
  if (opt.upload) { await upload(toExport, { tail, state, stateFile, log }); return; }

  // 5. Write CSV and remember exported logs.
  const out = path.resolve(opt.out || path.join(ROOT, 'out', `myflightbook-${from}_${to}.csv`));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, toCsv(toExport, tail));
  for (const d of toExport) markExported(state, d, out);
  saveState(stateFile, state);
  console.log(`\nWrote ${out}`);
  console.log('Import it at https://myflightbook.com/logbook/mvc/import?id=csv and check the preview before saving.');
}

main().catch((e) => {
  console.error(`Error: ${e.message}`);
  process.exitCode = 1;
});
