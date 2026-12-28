// Airport coordinates from the public OurAirports dataset, cached locally.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const AIRPORTS_URL = 'https://davidmegginson.github.io/ourairports-data/airports.csv';
const EARTH_RADIUS_NM = 3440.065;

/** Minimal RFC 4180 CSV parser (handles quoted fields, embedded commas/quotes/newlines). */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

export function distanceNm(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_NM * Math.asin(Math.sqrt(h));
}

/** Build a lookup from parsed OurAirports rows. Exact ICAO/GPS idents win over local/IATA codes. */
export function buildAirportIndex(rows) {
  const [header, ...data] = rows;
  const col = (name) => header.indexOf(name);
  const iIdent = col('ident'), iName = col('name'), iLat = col('latitude_deg'), iLon = col('longitude_deg');
  const primary = ['icao_code', 'gps_code', 'ident'].map(col).filter((i) => i >= 0);
  const secondary = ['local_code', 'iata_code'].map(col).filter((i) => i >= 0);
  const index = new Map();
  const add = (cols, r, a) => {
    for (const i of cols) {
      const code = (r[i] || '').trim().toUpperCase();
      if (code && !index.has(code)) index.set(code, a);
    }
  };
  const parsed = data
    .filter((r) => r.length > iLon)
    .map((r) => [r, { ident: r[iIdent], name: r[iName], lat: Number(r[iLat]), lon: Number(r[iLon]) }])
    .filter(([, a]) => Number.isFinite(a.lat) && Number.isFinite(a.lon));
  for (const [r, a] of parsed) add(primary, r, a);
  for (const [r, a] of parsed) add(secondary, r, a);
  return {
    size: index.size,
    lookup(code) {
      if (!code) return null;
      const c = String(code).trim().toUpperCase();
      return index.get(c) || (c.length === 3 ? index.get('K' + c) : null) || null;
    },
  };
}

export async function loadAirports({ cacheDir, maxAgeDays = 90, log = () => {} } = {}) {
  const dir = cacheDir || path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'flysto-sync');
  const file = path.join(dir, 'airports.csv');
  let fresh = false;
  try {
    fresh = Date.now() - fs.statSync(file).mtimeMs < maxAgeDays * 86400e3;
  } catch { /* not cached yet */ }
  if (!fresh) {
    log(`Downloading airport database (OurAirports) to ${file} ...`);
    const res = await fetch(AIRPORTS_URL);
    if (!res.ok) {
      if (fs.existsSync(file)) log(`Airport download failed (${res.status}); using stale cache.`);
      else throw new Error(`Airport database download failed: HTTP ${res.status}`);
    } else {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, await res.text());
    }
  }
  return buildAirportIndex(parseCsv(fs.readFileSync(file, 'utf8')));
}
