// Remembers which FlySto logs were already exported, so re-runs don't create duplicate MyFlightBook rows.
import fs from 'node:fs';

export function loadState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return { exported: {} };
    throw new Error(`Cannot read state file ${file}: ${e.message}`);
  }
}

export function saveState(file, state) {
  fs.writeFileSync(file, JSON.stringify(state, null, 2) + '\n');
}

export function markExported(state, day, csvFile) {
  const at = new Date().toISOString();
  for (const id of day.logIds) state.exported[id] = { date: day.date, file: csvFile, at };
}

/** Latest flight date already exported (YYYY-MM-DD), or null. */
export const lastExportedDate = (state) =>
  Object.values(state.exported).map((e) => e.date).sort().at(-1) || null;
