// Calendar-date arithmetic on "YYYY-MM-DD" strings. No time zones, no Date math drift.
// Business dates are civil dates in the company's time zone (default Africa/Cairo).

const RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isLeap(y) { return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0; }
export function daysInMonth(y, m) { return [31, isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]; }

export function parseDate(s) {
  const m = RE.exec(String(s));
  if (!m) throw new RangeError('INVALID_DATE');
  const y = +m[1], mo = +m[2], d = +m[3];
  if (y < 2000 || y > 2200 || mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo)) throw new RangeError('INVALID_DATE');
  return { y, m: mo, d };
}

export function isValidDate(s) { try { parseDate(s); return true; } catch { return false; } }

export function fmt({ y, m, d }) {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/**
 * Add k months to an ANCHOR date, clamping to the end of the month.
 * Always compute from the original anchor (never chain), so 01-31 +1 = 02-28/29 and +2 = 03-31.
 */
export function addMonths(anchor, k) {
  const { y, m, d } = parseDate(anchor);
  const total = y * 12 + (m - 1) + k;
  const ny = Math.floor(total / 12), nm = (total % 12) + 1;
  return fmt({ y: ny, m: nm, d: Math.min(d, daysInMonth(ny, nm)) });
}

export function addDays(date, n) {
  const { y, m, d } = parseDate(date);
  const t = Date.UTC(y, m - 1, d) + n * 86400000;
  const x = new Date(t);
  return fmt({ y: x.getUTCFullYear(), m: x.getUTCMonth() + 1, d: x.getUTCDate() });
}

export function compareDates(a, b) { return a < b ? -1 : a > b ? 1 : 0; } // ISO strings sort lexicographically

export function diffDays(a, b) {
  const p = parseDate(a), q = parseDate(b);
  return Math.round((Date.UTC(q.y, q.m - 1, q.d) - Date.UTC(p.y, p.m - 1, p.d)) / 86400000);
}

/** Today's civil date in a time zone, from a trusted clock (the server's). */
export function todayIn(timeZone = 'Africa/Cairo', now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Number of whole months elapsed from anchor to date (anchor-based, end-of-month aware). */
export function wholeMonthsBetween(anchor, date) {
  const a = parseDate(anchor), b = parseDate(date);
  let k = (b.y - a.y) * 12 + (b.m - a.m) + 1;
  while (k > 0 && addMonths(anchor, k) > date) k--;
  return Math.max(0, k);
}
