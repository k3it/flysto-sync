// Match logbook entries that have no FlySto links to FlySto logs, by date, route and time.

const code = (c) => (/^K[A-Z]{3}$/.test(c) ? c.slice(1) : c);

/** Airports in order: "KPAO  PAO KSQL" -> ["PAO", "SQL"]. The K prefix and repeats don't matter. */
export function routeCodes(route) {
  const out = [];
  for (const c of String(route || '').toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean).map(code)) if (out.at(-1) !== c) out.push(c);
  return out;
}

/**
 * entries: MyFlightBook flights of one date. logs: that date's unused FlySto logs in time order,
 * as { id, route, air, block } with times in hours.
 * Returns { matches: [{ entry, ids, how }], unmatched: [{ entry, why }] }. Each log is used at most once.
 */
export function matchDay(entries, logs) {
  const candidates = [];
  for (const entry of entries) {
    const want = routeCodes(entry.Route);
    const hours = entry.TotalFlightTime || 0;
    for (let i = 0; i < logs.length; i++) {
      for (let j = i + 1; j <= logs.length; j++) {
        const run = logs.slice(i, j);
        const got = routeCodes(run.map((l) => l.route).join(' '));
        const sum = (k) => run.reduce((s, l) => s + l[k], 0);
        const air = sum('air'), block = sum('block');
        if (!got.length || !want.length) continue;
        const exact = got.join() === want.join();
        const timeFits = hours >= air - 0.2 && hours <= block + 0.2 + 0.1 * run.length;
        // A lone entry covering the whole day needs less proof: the route alone, or the time plus both ends
        // (a stop may be missing), or the start plus nearly the exact block time (a typo in the route).
        const alone = entries.length === 1 && run.length === logs.length;
        const wholeDay = alone && got[0] === want[0] &&
          ((timeFits && got.at(-1) === want.at(-1)) || Math.abs(hours - block) <= 0.05);
        if (!(exact && (timeFits || alone)) && !wholeDay) continue;
        candidates.push({ entry, ids: run.map((l) => l.id), how: exact ? 'route' : 'whole day', cost: Math.min(Math.abs(hours - air), Math.abs(hours - block)) });
      }
    }
  }
  // Try every combination: match as many entries as possible, then get the times as close as possible.
  let best = { picks: [], cost: 0 };
  const search = (n, picks, cost, used) => {
    if (n === entries.length) {
      if (picks.length > best.picks.length || (picks.length === best.picks.length && cost < best.cost - 1e-9)) best = { picks, cost };
      return;
    }
    if (picks.length + entries.length - n < best.picks.length) return;
    for (const c of candidates) {
      if (c.entry !== entries[n] || c.ids.some((id) => used.has(id))) continue;
      search(n + 1, [...picks, c], cost + c.cost, new Set([...used, ...c.ids]));
    }
    search(n + 1, picks, cost, used);
  };
  search(0, [], 0, new Set());
  const matches = new Map(best.picks.map((c) => [c.entry, c]));
  return {
    matches: [...matches.values()].map(({ entry, ids, how }) => ({ entry, ids, how })),
    unmatched: entries.filter((e) => !matches.has(e)).map((entry) => ({
      entry,
      why: !logs.length ? 'no FlySto log that day' : candidates.some((c) => c.entry === entry) ? 'its log belongs to another entry' : 'route or time does not fit any log',
    })),
  };
}
