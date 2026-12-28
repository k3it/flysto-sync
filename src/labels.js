#!/usr/bin/env node
// Print a MyFlightBook export as 6x4" landscape labels laid out like a paper pilot logbook
// (both logbook pages' columns on one label), with page total / amount forward / total to date.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseCsv } from './airports.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const USAGE = `Usage: node src/labels.js --csv EXPORT.csv [options]

  --csv FILE        MyFlightBook CSV export (Logbook > Download)
  --forward FILE    Totals carried from the paper logbook (default: logbook-forward.json)
  --after DATE      Only flights after this date (default: lastPaperDate in the forward file)
  --rows N          Flight rows per label (default 12)
  --out FILE        Output HTML (default: out/logbook-labels.html)`;

// Hour columns, in logbook order. Values are kept as integer tenths to avoid float drift.
const HOURS = ['asel', 'amel', 'complex', 'aatd', 'dual', 'pic', 'day', 'night', 'xc', 'actual', 'sim'];
const COUNTS = ['appr', 'ldgDay', 'ldgNight'];

const num = (v) => {
  const n = parseFloat(String(v ?? '').trim());
  return Number.isFinite(n) ? n : 0;
};
const tenths = (h) => Math.round(h * 10);
const fmt = (t) => (t ? (t / 10).toFixed(1) : '');
const fmtCount = (n) => (n ? String(n) : '');
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/** KPAO -> PAO (US ICAO); everything else unchanged. */
const shortApt = (code) => (/^K[A-Z]{3}$/.test(code) ? code.slice(1) : code);
const modelName = (m) => String(m || '').split(',')[0].replace(/\(.*?\)/g, '').replace(/[-\s]/g, '').trim();

function readExport(file) {
  const [header, ...rows] = parseCsv(fs.readFileSync(file, 'utf8').replace(/^﻿/, '').trim());
  // MyFlightBook lists newest first; reverse so same-day legs are in flight order.
  return rows.reverse().map((r) => Object.fromEntries(header.map((h, i) => [h.trim(), r[i] ?? ''])));
}

/** One raw export row -> numbers we need (raw hours, not yet rounded). */
function toFlight(r) {
  const tail = r['Tail Number'] || r['Display Tail'] || '';
  const sim = /^SIM/i.test(tail) || num(r['Ground Simulator']) > 0;
  const total = num(r['Total Flight Time']);
  const hobbs = Math.max(0, num(r['Hobbs End']) - num(r['Hobbs Start']));
  const f = {
    date: r['Date'], tail, sim, model: modelName(r['Model']),
    route: String(r['Route'] || '').toUpperCase().split(/[\s,-]+/).filter(Boolean),
    appr: num(r['Approaches']),
    landings: sim ? 0 : num(r['Landings']),
    fsNight: sim ? 0 : num(r['FS Night Landings']),
    dual: num(r['Dual Received']), pic: sim ? 0 : num(r['PIC']),
    total: sim ? 0 : total,
    night: num(r['Night']), xc: sim ? 0 : num(r['X-Country']),
    actual: num(r['IMC']), sim: num(r['Simulated Instrument']),
    aatd: sim ? num(r['Ground Simulator']) || total || hobbs || num(r['Simulated Instrument']) : 0,
    complex: /^yes$/i.test(r['Complex'] || '') ? total : 0,
    cat: r['Category/Class'] || 'ASEL',
    remarks: [String(r['Comments'] || '').replace(/FlySto:\s*(https?:\/\/\S+\s*)+/gi, '').trim(),
      /Solo Time/i.test(r['Flight Properties'] || '') ? 'solo' : ''].filter(Boolean),
    key: JSON.stringify(r),
  };
  f.isSim = sim;
  return f;
}

/** Merge all of a day's entries for one aircraft into one logbook line. */
function mergeDay(flights) {
  const first = flights[0];
  const sum = (k) => flights.reduce((a, f) => a + f[k], 0);
  const tokens = [];
  for (const f of flights) for (const t of f.route.map(shortApt)) if (tokens.at(-1) !== t) tokens.push(t);
  const anyLegHadTwo = flights.some((f) => f.route.length > 1);
  const from = tokens[0] || '';
  const to = tokens.length > 1 ? tokens.slice(1).join(' ') : anyLegHadTwo ? from : 'local';

  const total = tenths(sum('total'));
  const night = Math.min(total || Infinity, tenths(sum('night')));
  const isAsel = /SEL/i.test(first.cat);
  const row = {
    date: first.date, model: first.model,
    ident: first.isSim ? 'SIM' : first.tail.replace(/^N/i, ''),
    from, to,
    asel: !first.isSim && isAsel ? total : 0,
    amel: !first.isSim && /MEL/i.test(first.cat) ? total : 0,
    complex: tenths(sum('complex')),
    aatd: tenths(sum('aatd')),
    dual: tenths(sum('dual')), pic: tenths(sum('pic')),
    night: first.isSim ? 0 : night,
    day: first.isSim ? 0 : total - night,
    xc: tenths(sum('xc')), actual: tenths(sum('actual')), sim: tenths(sum('sim')),
    appr: sum('appr'), ldgNight: sum('fsNight'), ldgDay: sum('landings') - sum('fsNight'),
    total,
    remarks: [...new Set(flights.flatMap((f) => f.remarks))].join('; '),
    warnings: [],
  };
  if (first.isSim && !row.aatd) row.warnings.push('AATD session with no time recorded');
  if (first.isSim && !row.aatd) row.remarks = row.remarks || 'time not logged';
  return row;
}

function buildRows(records, after) {
  const warnings = [];
  const seen = new Set();
  const byDay = new Map();
  for (const r of records) {
    if (!r['Date'] || r['Date'] <= after) continue;
    const f = toFlight(r);
    if (seen.has(f.key)) { warnings.push(`${f.date}: identical duplicate entry (${f.route.join(' ')}) skipped`); continue; }
    seen.add(f.key);
    const k = `${f.date}|${f.tail}`;
    if (!byDay.has(k)) byDay.set(k, []);
    byDay.get(k).push(f);
  }
  const rows = [...byDay.values()].map(mergeDay).sort((a, b) => a.date.localeCompare(b.date));
  for (const r of rows) for (const w of r.warnings) warnings.push(`${r.date}: ${w}`);
  return { rows, warnings };
}

/** Split into labels: at most n rows each, and a new label when the year changes. */
function paginate(rows, n) {
  const pages = [];
  for (const r of rows) {
    const cur = pages.at(-1);
    if (!cur || cur.rows.length >= n || cur.year !== r.date.slice(0, 4)) pages.push({ year: r.date.slice(0, 4), rows: [r] });
    else cur.rows.push(r);
  }
  return pages;
}

const COLS = [
  // key, header, width (in), align
  ['date', 'DATE', 0.33, 'l'], ['model', 'MAKE<br>MODEL', 0.30, 'l'], ['ident', 'IDENT', 0.34, 'l'],
  ['from', 'FROM', 0.27, 'l'], ['to', 'TO', 0.56, 'l'],
  ['asel', 'ASEL', 0.27, 'r'], ['amel', 'AMEL', 0.21, 'r'], ['complex', 'CPLX', 0.21, 'r'],
  ['aatd', 'AATD', 0.21, 'r'], ['dual', 'DUAL<br>RCVD', 0.27, 'r'], ['pic', 'PIC', 0.27, 'r'],
  ['day', 'DAY', 0.27, 'r'], ['night', 'NIGHT', 0.22, 'r'], ['xc', 'X-C', 0.27, 'r'],
  ['actual', 'ACT<br>INST', 0.21, 'r'], ['sim', 'SIM<br>INST', 0.23, 'r'],
  ['appr', 'APPR', 0.2, 'c'], ['ldgDay', 'D', 0.15, 'c'], ['ldgNight', 'N', 0.15, 'c'],
  ['total', 'TOTAL', 0.27, 'r'], ['remarks', 'REMARKS', null, 'l'],
];

function cell(key, row) {
  if (HOURS.includes(key) || key === 'total') return fmt(row[key]);
  if (COUNTS.includes(key)) return fmtCount(row[key]);
  if (key === 'date') { const [, m, d] = row.date.split('-').map(Number); return `${m}/${d}`; }
  return row[key] ?? '';
}

function renderLabel(page, idx, count, forward) {
  const keys = [...HOURS, 'total'];
  const pageTot = Object.fromEntries([...keys, ...COUNTS].map((k) => [k, page.rows.reduce((a, r) => a + r[k], 0)]));
  const toDate = Object.fromEntries(keys.map((k) => [k, forward[k] + pageTot[k]]));
  const blank = { ...Object.fromEntries([...keys, ...COUNTS].map((k) => [k, 0])) };

  const body = page.rows.map((r) => `<tr>${COLS.map(([k, , , a]) =>
    `<td class="${a}${k === 'to' || k === 'remarks' ? ' wrap' : ''}">${esc(cell(k, r))}</td>`).join('')}</tr>`);
  while (body.length < page.size) body.push(`<tr>${COLS.map(() => '<td></td>').join('')}</tr>`);

  const totalRow = (label, vals, counts) => `<tr><th colspan="5" class="l">${label}</th>${COLS.slice(5).map(([k, , , a]) => {
    if (k === 'remarks') return '<td></td>';
    const v = COUNTS.includes(k) ? (counts ? fmtCount(vals[k]) : '') : fmt(vals[k]);
    return `<td class="${a}">${v}</td>`;
  }).join('')}</tr>`;

  return `<section class="label">
<div class="top"><span><b>YEAR ${page.year}</b></span><span>LABEL ${idx + 1} / ${count}</span></div>
<table>
<colgroup>${COLS.map(([, , w]) => `<col${w ? ` style="width:${w}in"` : ''}>`).join('')}</colgroup>
<thead>
<tr><th rowspan="2" class="l">DATE</th><th colspan="2">AIRCRAFT</th><th colspan="2">ROUTE</th>
<th colspan="3">CATEGORY</th><th rowspan="2">AATD<br>GND<br>TRNR</th><th colspan="2">PILOT TIME</th>
<th colspan="5">CONDITIONS OF FLIGHT</th><th rowspan="2">INST<br>APP</th><th colspan="2">LDG</th>
<th rowspan="2">TOTAL<br>FLT</th><th rowspan="2" class="l">REMARKS</th></tr>
<tr>${COLS.filter(([k]) => !['date', 'aatd', 'appr', 'total', 'remarks'].includes(k)).map(([, h]) => `<th>${h}</th>`).join('')}</tr>
</thead>
<tbody>${body.join('\n')}</tbody>
<tfoot>
${totalRow('PAGE TOTAL', pageTot, true)}
${totalRow('AMOUNT FORWARD', { ...blank, ...Object.fromEntries(keys.map((k) => [k, forward[k]])) }, false)}
${totalRow('TOTAL TO DATE', toDate, false)}
</tfoot>
</table>
<div class="sig"><span>I certify that the statements made by me on this form are true.</span><span class="line">Pilot signature</span></div>
</section>`;
}

function renderHtml(pages, forward0) {
  let forward = Object.fromEntries([...HOURS, 'total'].map((k) => [k, tenths(forward0[k] || 0)]));
  const labels = pages.map((p, i) => {
    const html = renderLabel(p, i, pages.length, forward);
    for (const k of Object.keys(forward)) forward[k] += p.rows.reduce((a, r) => a + r[k], 0);
    return html;
  });
  return { forward, html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Logbook Labels</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;600&display=swap" rel="stylesheet">
<style>
@page { size: 6in 4in; margin: 0; }
* { box-sizing: border-box; }
html, body { margin: 0; background: #fff; color: #000; }
body { font-family: 'IBM Plex Mono', monospace; font-size: 6pt; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.label { width: 6in; height: 4in; padding: 0.12in 0.12in 0.1in; display: flex; flex-direction: column; overflow: hidden; break-after: page; page-break-after: always; }
.label:last-child { break-after: auto; page-break-after: auto; }
@media screen { body { background: #ddd; } .label { background: #fff; margin: 0.25in auto; box-shadow: 0 1px 4px rgba(0,0,0,.3); } }
.top { display: flex; justify-content: space-between; font-size: 6pt; margin-bottom: 0.03in; letter-spacing: .02em; }
table { width: 100%; table-layout: fixed; border-collapse: collapse; }
th, td { border: 0.6pt solid #000; padding: 0 1.5pt; overflow: hidden; white-space: nowrap; line-height: 1.12; }
thead th { font-weight: 600; font-size: 4.6pt; text-align: center; vertical-align: middle; padding: 1pt 0.5pt; white-space: normal; }
thead tr:first-child th { font-size: 4.8pt; }
tbody td { height: 0.205in; vertical-align: middle; }
td.wrap { white-space: normal; font-size: 5.2pt; line-height: 1.05; word-break: break-word; }
tbody td.wrap { overflow: hidden; }
.l { text-align: left; } .r { text-align: right; font-variant-numeric: tabular-nums; } .c { text-align: center; }
tfoot th, tfoot td { height: 0.17in; font-weight: 600; font-size: 5.6pt; }
tfoot th { font-size: 5pt; letter-spacing: .03em; }
tfoot tr:first-child > * { border-top: 1.4pt solid #000; }
.sig { display: flex; justify-content: space-between; align-items: flex-end; margin-top: auto; font-size: 4.6pt; }
.sig .line { border-top: 0.6pt solid #000; width: 1.9in; padding-top: 1pt; }
</style></head><body>
${labels.join('\n')}
</body></html>` };
}

function main() {
  const { values: opt } = parseArgs({ options: {
    csv: { type: 'string' }, forward: { type: 'string' }, after: { type: 'string' },
    rows: { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (opt.help || !opt.csv) { console.log(USAGE); process.exitCode = opt.help ? 0 : 2; return; }

  const forwardFile = opt.forward || path.join(ROOT, 'logbook-forward.json');
  if (!fs.existsSync(forwardFile)) throw new Error(`${forwardFile} not found; copy logbook-forward.example.json to it and fill in your totals`);
  const forward = JSON.parse(fs.readFileSync(forwardFile, 'utf8'));
  const after = opt.after || forward.lastPaperDate;
  if (!after) throw new Error('--after is required (or set lastPaperDate in the forward file)');
  const perLabel = Number(opt.rows || 12);

  const { rows, warnings } = buildRows(readExport(opt.csv), after);
  if (!rows.length) { console.error(`No flights after ${after}.`); return; }
  const pages = paginate(rows, perLabel).map((p) => ({ ...p, size: perLabel }));
  const { html, forward: end } = renderHtml(pages, forward);

  const out = path.resolve(opt.out || path.join(ROOT, 'out', 'logbook-labels.html'));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, html);

  console.log(`${rows.length} logbook lines after ${after} -> ${pages.length} labels: ${out}`);
  console.log('Total to date: ' + [...HOURS, 'total'].map((k) => `${k} ${fmt(end[k]) || '0.0'}`).join(', '));
  for (const w of warnings) console.log(`  ! ${w}`);
}

try { main(); } catch (e) { console.error(`Error: ${e.message}`); process.exitCode = 1; }
