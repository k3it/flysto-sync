// MyFlightBook CSV import format (columns from the MyFlightBook import template).

export const COLUMNS = [
  'Date', 'Tail Number', 'Model', 'Approaches', 'Hold', 'Landings', 'FS Night Landings', 'FS Day Landings',
  'X-Country', 'Night', 'IMC', 'Simulated Instrument', 'Ground Simulator', 'Dual Received', 'CFI', 'SIC',
  'PIC', 'Total Flight Time', 'Route', 'Comments',
];

const esc = (v) => {
  const s = v == null ? '' : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const hours = (h) => (h ? h.toFixed(1) : '0');

/** yyyy-mm-dd -> M/d/yyyy (MyFlightBook's documented date format). */
export const mfbDate = (iso) => {
  const [y, m, d] = iso.split('-').map(Number);
  return `${m}/${d}/${y}`;
};

export function toRow(day, tail) {
  return {
    'Date': mfbDate(day.date),
    'Tail Number': tail,
    'Landings': day.landings,
    'FS Night Landings': day.fsNight,
    'FS Day Landings': day.fsDay,
    'X-Country': hours(day.xc),
    'Night': hours(day.night),
    'PIC': hours(day.pic),
    'Total Flight Time': hours(day.total),
    'Route': day.route,
    'Comments': day.comments,
  };
}

export function toCsv(days, tail) {
  const lines = [COLUMNS.join(',')];
  for (const day of days) {
    const row = toRow(day, tail);
    lines.push(COLUMNS.map((c) => esc(row[c])).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}
