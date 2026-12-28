// Turn FlySto logs into legs, merge same-day legs, and compute logbook totals.
import SunCalc from 'suncalc';
import tzlookup from '@photostructure/tz-lookup';
import { distanceNm } from './airports.js';

const CIVIL_TWILIGHT_DEG = -6; // FAR 1.1 night: end of evening to beginning of morning civil twilight
const HOUR = 3600e3;

const normTail = (t) => String(t || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function param(log, name) {
  const p = (log.parameters || []).find((x) => x.name?.toLowerCase() === name.toLowerCase());
  return p ? p.value : undefined;
}
const toDate = (v) => {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};
const subParam = (obj, name) =>
  (obj.parameters || []).find((x) => x.name?.toLowerCase() === name.toLowerCase())?.value;

/** Is this approach entry an actual landing (full stop or touch-and-go), not a go-around/low approach? */
function isLanding(a) {
  const text = `${a.type || ''} ${subParam(a, 'Type') || ''}`;
  if (/go.?around|missed|low.?approach|low.?pass/i.test(text)) return false;
  return /landing|touch|stop/i.test(text);
}
function fullStopKind(a) {
  const text = `${a.type || ''} ${subParam(a, 'Type') || ''}`;
  if (/full/i.test(text)) return true;
  if (/touch|stop.?and.?go/i.test(text)) return false;
  return null; // unknown
}

/** Normalize one FlySto log into a leg. */
export function toLeg(log) {
  const takeoffs = [...(log.takeoffs || [])].sort((a, b) => new Date(a.time) - new Date(b.time));
  const landingApproaches = (log.approaches || [])
    .filter(isLanding)
    .sort((a, b) => new Date(a.time) - new Date(b.time));

  const takeoff = toDate(param(log, 'Takeoff time')) || toDate(takeoffs[0]?.time);
  const landing = toDate(param(log, 'Landing time')) || toDate(landingApproaches.at(-1)?.time);
  const blockStart = toDate(param(log, 'Brakes off'));
  const blockEnd = toDate(param(log, 'Brakes on'));
  const from = log.from || takeoffs[0]?.airport || null;
  const to = log.to || landingApproaches.at(-1)?.airport || null;

  let landings = landingApproaches.map((a, i) => {
    const kind = fullStopKind(a);
    return {
      time: toDate(a.time),
      airport: a.airport || null,
      // Unknown type: assume only the last landing of the log is a full stop.
      fullStop: kind ?? i === landingApproaches.length - 1,
    };
  });
  if (!landings.length) {
    const n = parseInt(param(log, 'Takeoffs/landings'), 10) || (landing || to ? 1 : 0);
    landings = Array.from({ length: n }, (_, i) => ({
      time: i === n - 1 ? landing : null,
      airport: i === n - 1 ? to : null,
      fullStop: i === n - 1,
    }));
  }

  const airtimeParam = Number(param(log, 'Airtime'));
  const airMin = Number.isFinite(airtimeParam) && airtimeParam > 0
    ? airtimeParam
    : takeoff && landing ? (landing - takeoff) / 60e3 : null;
  const blockMin = blockStart && blockEnd ? (blockEnd - blockStart) / 60e3 : null;

  return {
    id: log.id,
    url: log.url || (log.id ? `https://www.flysto.net/logs/${log.id}` : null),
    tail: log.aircraft || null,
    from, to, takeoff, landing, blockStart, blockEnd, airMin, blockMin,
    landings,
    directNm: Number(param(log, 'Direct distance')) || null,
    remarks: param(log, 'Remarks') || null,
    files: log.files || [],
  };
}

export function filterByTail(logs, tail) {
  const want = normTail(tail);
  return logs.filter((l) => normTail(l.aircraft) === want);
}

function localDate(date, airport, fallbackTz) {
  let timeZone = fallbackTz;
  if (airport) {
    try { timeZone = tzlookup(airport.lat, airport.lon); } catch { /* keep fallback */ }
  }
  // en-CA formats as YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

/** Time interval (and minutes) counted as flight time for a leg. */
function legInterval(leg, timeBasis) {
  const block = leg.blockStart && leg.blockEnd ? [leg.blockStart, leg.blockEnd] : null;
  const air = leg.takeoff && leg.landing ? [leg.takeoff, leg.landing] : null;
  const [start, end] = (timeBasis === 'air' ? air || block : block || air) || [null, null];
  let minutes = start && end ? (end - start) / 60e3 : null;
  if (timeBasis === 'air' && leg.airMin) minutes = leg.airMin;
  if (minutes == null) minutes = (timeBasis === 'air' ? leg.airMin ?? leg.blockMin : leg.blockMin ?? leg.airMin);
  return { start, end, minutes };
}

/** Position along the leg at time t, interpolated between known airport fixes. */
function positionAt(fixes, t) {
  if (t <= fixes[0].t) return fixes[0];
  for (let i = 1; i < fixes.length; i++) {
    if (t <= fixes[i].t) {
      const a = fixes[i - 1], b = fixes[i];
      const f = b.t - a.t > 0 ? (t - a.t) / (b.t - a.t) : 1;
      return { lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f };
    }
  }
  return fixes.at(-1);
}

/** Minutes between start and end where the sun is below civil twilight at the aircraft's position. */
export function nightMinutes(start, end, fixes) {
  if (!start || !end || !fixes.length || end <= start) return 0;
  const stepMs = 30e3;
  let night = 0;
  for (let t = start.getTime(); t < end.getTime(); t += stepMs) {
    const slice = Math.min(stepMs, end.getTime() - t);
    const p = positionAt(fixes, t + slice / 2);
    const alt = SunCalc.getPosition(new Date(t + slice / 2), p.lat, p.lon).altitude * (180 / Math.PI);
    if (alt < CIVIL_TWILIGHT_DEG) night += slice;
  }
  return night / 60e3;
}

/** FAR 61.57(b): night landing = between 1 hour after sunset and 1 hour before sunrise. */
export function isNightLanding(time, airport) {
  if (!time || !airport) return false;
  const { sunrise, sunset } = SunCalc.getTimes(time, airport.lat, airport.lon);
  if (Number.isNaN(sunrise?.getTime()) || Number.isNaN(sunset?.getTime())) {
    // Polar day/night: fall back to sun altitude.
    return SunCalc.getPosition(time, airport.lat, airport.lon).altitude < 0;
  }
  return time.getTime() >= sunset.getTime() + HOUR || time.getTime() <= sunrise.getTime() - HOUR;
}

/** Minutes -> hours rounded to tenths: 'nearest' (default) or 'up' (ceiling). */
export function toTenths(minutes, mode = 'nearest') {
  const tenths = minutes / 6;
  return (mode === 'up' ? Math.ceil(tenths - 1e-9) : Math.round(tenths)) / 10;
}

/**
 * Group legs by local date at the departure airport and compute one logbook row per day.
 * opts: { airports, timeBasis: 'block'|'air', xcMinNm, fallbackTz, rounding: 'nearest'|'up', logPic }
 */
export function buildDays(legs, { airports, timeBasis = 'block', xcMinNm = 50, fallbackTz, rounding = 'nearest', logPic = true } = {}) {
  const tz = fallbackTz || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const ap = (code) => airports?.lookup(code) || null;

  const byDate = new Map();
  for (const leg of legs) {
    const start = leg.blockStart || leg.takeoff;
    if (!start) continue;
    // No departure airport (recording started in the air): use the arrival airport's timezone.
    const date = localDate(start, ap(leg.from) || ap(leg.to), tz);
    if (!byDate.has(date)) byDate.set(date, []);
    byDate.get(date).push({ ...leg, start });
  }

  const days = [];
  for (const [date, dayLegs] of [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    dayLegs.sort((a, b) => a.start - b.start);
    const warnings = [];
    const route = [];
    const push = (code) => { if (code && route.at(-1) !== code.toUpperCase()) route.push(code.toUpperCase()); };

    let totalMin = 0, nightMin = 0, landings = 0, fsDay = 0, fsNight = 0;
    const landingPoints = [];
    for (const leg of dayLegs) {
      push(leg.from);
      for (const l of leg.landings) push(l.airport);
      push(leg.to);

      const { start, end, minutes } = legInterval(leg, timeBasis);
      if (minutes == null) { warnings.push(`log ${leg.id}: no flight time available`); continue; }
      totalMin += minutes;

      const fixes = [
        { t: (leg.takeoff || start)?.getTime(), ...ap(leg.from) },
        ...leg.landings.map((l) => ({ t: l.time?.getTime(), ...ap(l.airport) })),
        { t: (leg.landing || end)?.getTime(), ...ap(leg.to) },
      ].filter((f) => Number.isFinite(f.t) && Number.isFinite(f.lat));
      if (!fixes.length) warnings.push(`log ${leg.id}: airports ${leg.from}/${leg.to} not found; night time not computed`);
      nightMin += Math.min(minutes, nightMinutes(start, end, fixes));

      for (const l of leg.landings) {
        landings++;
        const lap = ap(l.airport);
        if (l.airport && lap) landingPoints.push({ code: l.airport, ...lap });
        if (!l.fullStop) continue;
        if (!lap && l.time) warnings.push(`log ${leg.id}: landing airport ${l.airport} unknown; counted as day landing`);
        if (isNightLanding(l.time, lap)) fsNight++; else fsDay++;
      }
    }

    // Cross-country: any landing at least xcMinNm straight-line from the day's original departure.
    const first = dayLegs[0];
    if (!first.from) {
      warnings.push(`log ${first.id}: FlySto has no departure airport (recording likely started airborne); ` +
        `assumed it departed ${first.to || 'from an unknown airport'} - check this row`);
    }
    const origin = ap(first.from) || (!first.from ? ap(first.to) : null);
    let maxNm = 0;
    if (origin) {
      for (const p of landingPoints) maxNm = Math.max(maxNm, distanceNm(origin, p));
    } else {
      warnings.push(`departure airport ${first.from} not in airport database; using FlySto per-leg direct distance for cross-country`);
      for (const leg of dayLegs) maxNm = Math.max(maxNm, leg.directNm || 0);
    }

    const total = toTenths(totalMin, rounding);
    const night = Math.min(total, toTenths(nightMin, rounding));
    const xc = maxNm >= xcMinNm ? total : 0;
    const remarks = dayLegs.map((l) => l.remarks).filter(Boolean);
    const comments = [...remarks, `FlySto: ${dayLegs.map((l) => l.url).filter(Boolean).join(' ')}`].join(' | ');

    days.push({
      date, legs: dayLegs, logIds: dayLegs.map((l) => l.id),
      route: route.join(' '), total, pic: logPic ? total : 0, night, xc, maxNm: Math.round(maxNm),
      landings, fsDay, fsNight, comments, warnings,
    });
  }
  return days;
}
