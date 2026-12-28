// Turn the Dynon SkyView logs behind a day's legs into one GPX track for MyFlightBook.
import zlib from 'node:zlib';
import { parseCsv } from './airports.js';

const FT_TO_M = 0.3048;
const KT_TO_MPS = 1852 / 3600;
const MAX_FILE_BYTES = 200e6;

/** Extract the only file from a ZIP archive. */
export function unzipSingle(buf) {
  const end = buf.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  if (end < 0) throw new Error('not a ZIP archive');
  if (buf.readUInt16LE(end + 10) !== 1) throw new Error('expected exactly one file in the ZIP archive');
  const dir = buf.readUInt32LE(end + 16);
  const method = buf.readUInt16LE(dir + 10);
  const size = buf.readUInt32LE(dir + 20);
  const local = buf.readUInt32LE(dir + 42);
  const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
  const data = buf.subarray(start, start + size);
  if (method === 0) return data;
  if (method === 8) return zlib.inflateRawSync(data, { maxOutputLength: MAX_FILE_BYTES });
  throw new Error(`unsupported ZIP compression method ${method}`);
}

/** Dynon USER_LOG_DATA CSV -> GPS points in time order. GPS time is UTC. */
export function parseDynon(text) {
  const rows = parseCsv(text);
  const header = (rows[0] || []).map((h) => h.trim());
  const col = (name) => {
    const i = header.findIndex((h) => h.toLowerCase().startsWith(name));
    if (i < 0) throw new Error(`no "${name}" column; is this a Dynon USER_LOG_DATA file?`);
    return i;
  };
  const c = { fix: col('gps fix quality'), time: col('gps date & time'), lat: col('latitude'), lon: col('longitude'), alt: col('gps altitude'), speed: col('ground speed') };
  const num = (v) => (v == null || v.trim() === '' ? NaN : Number(v));
  const points = new Map(); // keyed by time: the log can repeat a GPS second
  for (const r of rows.slice(1)) {
    const m = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)/.exec(r[c.time]?.trim() || '');
    if (!m || !(num(r[c.fix]) > 0)) continue;
    const t = Date.parse(`${m[1]}T${m[2]}Z`);
    const lat = num(r[c.lat]), lon = num(r[c.lon]);
    if (!Number.isFinite(t) || !(Math.abs(lat) <= 90) || !(Math.abs(lon) <= 180) || (lat === 0 && lon === 0)) continue;
    if (!points.has(t)) points.set(t, { t, lat, lon, altFt: num(r[c.alt]), kts: num(r[c.speed]) });
  }
  return [...points.values()].sort((a, b) => a.t - b.t);
}

/** One GPX track with one segment per leg. */
export function toGpx(segments) {
  const pt = (p) => `<trkpt lat="${p.lat}" lon="${p.lon}">` +
    (Number.isFinite(p.altFt) ? `<ele>${(p.altFt * FT_TO_M).toFixed(1)}</ele>` : '') +
    `<time>${new Date(p.t).toISOString().slice(0, 19)}Z</time>` +
    (Number.isFinite(p.kts) ? `<extensions><speed>${(p.kts * KT_TO_MPS).toFixed(2)}</speed></extensions>` : '') +
    '</trkpt>';
  return '<?xml version="1.0" encoding="UTF-8"?>\n<gpx xmlns="http://www.topografix.com/GPX/1/1" version="1.1" creator="flysto-sync"><trk>\n' +
    segments.map((s) => `<trkseg>\n${s.map(pt).join('\n')}\n</trkseg>`).join('\n') + '\n</trk></gpx>\n';
}

/**
 * Build the day's track, or gpx: null when no leg has usable data.
 * download(fileId) returns the ZIP as a Buffer; download errors are thrown, unusable data only warns.
 */
export async function dayTelemetry(day, download) {
  const segments = [];
  const warnings = [];
  for (const leg of day.legs) {
    const from = (leg.blockStart || leg.takeoff)?.getTime();
    const to = (leg.blockEnd || leg.landing)?.getTime();
    const files = leg.files.filter((f) => /dynon/i.test(f.format || ''));
    if (!files.length || !from || !to) { warnings.push(`log ${leg.id}: no Dynon log file, so no track`); continue; }
    const points = new Map();
    for (const f of files) {
      const zip = await download(f.id);
      try {
        // A log file can hold several flights; keep only this leg's part.
        for (const p of parseDynon(unzipSingle(zip).toString('utf8'))) if (p.t >= from && p.t <= to) points.set(p.t, p);
      } catch (e) { warnings.push(`log ${leg.id}: cannot read ${f.name}: ${e.message}`); }
    }
    if (points.size) segments.push([...points.values()].sort((a, b) => a.t - b.t));
    else warnings.push(`log ${leg.id}: no GPS points during the flight, so no track`);
  }
  return { gpx: segments.length ? toGpx(segments) : null, points: segments.flat().length, warnings };
}
