// Excel import rules. The phone reads the names (it alone can), matches them to existing investors and groups the
// rows; the server re-validates every amount, rate, date and count itself (importTerms).
// One sheet row = one deposit. The date is the deposit date, or the START OF THE CURRENT CYCLE for an old deposit:
// older history stays outside the system (D-15), so an imported deposit never needs past Tasfya closures.
import { normalizeDigits, parseMoney, parseRate, principalFromProfit, monthlyProfit, formatMoney } from './money.js';
import { isValidDate, compareDates, fmt } from './dates.js';
import { validateDepositTerms, buildCycles, cycleInstallments, PAYOUT } from './accounting.js';

export const MAX_IMPORT_ROWS = 500;

/** Columns of the template, in order, with the header words that identify each one (any order is accepted). */
export const IMPORT_COLUMNS = [
  { key: 'name', title: 'الاسم', required: true, match: ['اسم', 'name'] },
  { key: 'phone', title: 'الهاتف', match: ['هاتف', 'موبايل', 'محمول', 'جوال', 'phone', 'mobile'] },
  { key: 'investorNotes', title: 'ملاحظات المستثمر', match: ['ملاحظاتالمستثمر'] },
  { key: 'amount', title: 'المبلغ', required: true, match: ['مبلغ', 'راسالمال', 'amount', 'principal'] },
  { key: 'monthlyProfit', title: 'الربح الشهري (لو المبلغ غير معروف)', match: ['ربحالشهري', 'ربحشهري', 'مسحوبات', 'مسحوب', 'ربح', 'profit'] },
  { key: 'rate', title: 'النسبة الشهرية %', required: true, match: ['نسبه', 'rate'] },
  { key: 'startDate', title: 'تاريخ الإيداع أو بداية الدورة الحالية', required: true, match: ['تاريخ', 'date'] },
  { key: 'payout', title: 'الصرف (شهري/سنوي)', required: true, match: ['صرف', 'payout'] },
  { key: 'tasfya', title: 'التصفية (6/12)', required: true, match: ['تصفيه', 'tasfya'] },
  { key: 'paid', title: 'شهور مدفوعة من الدورة الحالية', match: ['مدفوع', 'paid'] },
  { key: 'depositNote', title: 'ملاحظة الإيداع', match: ['ملاحظهالايداع', 'ملاحظه', 'note'] },
];

const normHeader = (s) => String(s ?? '').toLowerCase()
  .replace(/[ً-ٰٟ]/g, '') // harakat
  .replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/^ال/, '')
  .replace(/[\s_\-()/%٪.:]/g, '');

/** Map header cells to column keys. More specific matches win (e.g. "ملاحظات المستثمر" before "ملاحظة"). */
export function mapHeader(headerRow) {
  const map = {}; const used = new Set();
  const specificity = (c) => Math.max(...c.match.map((m) => m.length));
  for (const col of [...IMPORT_COLUMNS].sort((a, b) => specificity(b) - specificity(a))) {
    const idx = headerRow.findIndex((h, i) => !used.has(i) && col.match.some((m) => normHeader(h).includes(m)));
    if (idx >= 0) { map[col.key] = idx; used.add(idx); }
  }
  // the capital can be worked out from the monthly profit
  const missing = IMPORT_COLUMNS.filter((c) => c.required && map[c.key] === undefined && !(c.key === 'amount' && map.monthlyProfit !== undefined)).map((c) => c.title);
  return { map, missing };
}

/** Turn a sheet (array of rows of strings) into raw import rows. The first non-empty row is the header. */
export function sheetToRows(matrix) {
  const start = matrix.findIndex((r) => r.some((c) => String(c ?? '').trim() !== ''));
  if (start < 0) return { rows: [], missing: IMPORT_COLUMNS.filter((c) => c.required).map((c) => c.title) };
  const { map, missing } = mapHeader(matrix[start]);
  const rows = [];
  for (let i = start + 1; i < matrix.length; i++) {
    const r = matrix[i];
    if (!r.some((c) => String(c ?? '').trim() !== '')) continue; // blank lines are skipped
    const raw = { rowNo: i + 1 };
    for (const [k, idx] of Object.entries(map)) raw[k] = String(r[idx] ?? '').trim();
    rows.push(withAmount(raw));
  }
  return { rows, missing };
}

/**
 * A row with the monthly profit and no amount gets its amount here, on the phone, before anything is checked or sent:
 * the server receives an ordinary amount. With both, they must agree. The deposit note says where the amount came from.
 */
export function withAmount(raw) {
  const profitText = cleanNumber(normalizeDigits(raw.monthlyProfit ?? ''), 2);
  if (!profitText) return raw;
  let profit = null, ratePpm = null;
  try { profit = parseMoney(profitText); } catch { return { ...raw, profitError: 'PROFIT_INVALID' }; }
  try { ratePpm = parseRate(cleanNumber(normalizeDigits(raw.rate ?? '').replace(/[%٪]/g, ''), 4)); } catch { return raw; } // the rate's own error is reported
  if (raw.amount) {
    let given = null; try { given = parseMoney(cleanNumber(normalizeDigits(raw.amount), 2)); } catch { return raw; }
    return monthlyProfit(given, ratePpm) === profit ? raw : { ...raw, profitError: 'PROFIT_MISMATCH' };
  }
  try {
    const { principal, min, max } = principalFromProfit(profit, ratePpm);
    const pounds = (x) => formatMoney(x);
    const note = 'رأس المال محسوب من الربح الشهري' + (min === max ? '' : ` (أي مبلغ من ${pounds(min)} إلى ${pounds(max)} يعطي نفس الربح)`);
    return { ...raw, amount: (principal / 100n).toString(), amountFromProfit: true, depositNote: [raw.depositNote, note].filter(Boolean).join(' · ') };
  } catch (e) { return { ...raw, profitError: e.code ?? 'PROFIT_INVALID' }; }
}

/** Excel stores numbers as binary doubles ("1.6000000000000001"); reduce to the decimals that can be meant. */
function cleanNumber(s, decimals) {
  if (/^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(s) && (/e/i.test(s) || (s.split('.')[1] ?? '').length > decimals)) {
    const n = Number(s);
    if (!Number.isFinite(n) || Math.abs(n) >= 1e15) return s;
    return n.toFixed(decimals).replace(/\.?0+$/, '');
  }
  return s;
}

/** Excel date serial (1900 system) -> ISO date. 45658 -> 2025-01-01. */
export function excelSerialToDate(n) {
  const ms = Math.round((Number(n) - 25569) * 864e5);
  const d = new Date(ms);
  return fmt({ y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() });
}

/** Accepts 2026-01-15, 2026/1/15, 15/01/2026, 15-1-2026, Arabic digits, or an Excel serial number. */
export function parseImportDate(input) {
  const s = normalizeDigits(input);
  if (/^\d{5}(\.\d+)?$/.test(s)) { const n = Number(s); if (n > 36000 && n < 80000) return excelSerialToDate(Math.floor(n)); }
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s);
  if (m) return check(m[1], m[2], m[3]);
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s); // day first (Egyptian usage)
  if (m) return check(m[3], m[2], m[1]);
  return null;
  function check(y, mo, d) { const iso = `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`; return isValidDate(iso) ? iso : null; }
}

/** Optional phone: null when empty, undefined when it is not a phone number. */
export function normalizePhone(p) {
  if (p == null || String(p).trim() === '') return null;
  const s = normalizeDigits(p).replace(/[\-()]/g, '');
  return /^\+?\d{6,15}$/.test(s) ? s : undefined; // undefined = invalid
}

const PAYOUT_WORDS = { monthly: ['شهري', 'شهريا', 'شهرى', 'monthly', 'm'], annual: ['سنوي', 'سنويا', 'سنوى', 'annual', 'yearly', 'y'] };

/**
 * Amounts, rate, dates and counts of one row. Returns { value, errors[] }; value is null when there are errors.
 * `today` is the server's business date; `payoutDay` the common pay day of the settings.
 */
export function importTerms(raw, { today, payoutDay }) {
  const errors = [];
  const err = (field, code) => errors.push({ field, code });
  let principal = null;
  try { principal = parseMoney(cleanNumber(normalizeDigits(raw.amount ?? ''), 2)); if (principal <= 0n) throw new Error(); } catch { err('amount', 'INVALID_AMOUNT'); }
  let ratePpm = null;
  const rateText = cleanNumber(normalizeDigits(raw.rate ?? '').replace(/[%٪]/g, ''), 4);
  try {
    ratePpm = parseRate(rateText);
    // a cell formatted as "%" in Excel holds 0.016 for 1.6%: refuse rather than guess
    if (ratePpm < 1000n) { ratePpm = null; err('rate', 'RATE_LOOKS_LIKE_FRACTION'); }
  } catch (e) { err('rate', e.code === 'RATE_USE_DOT' ? 'RATE_USE_DOT' : 'INVALID_RATE'); }

  const startDate = parseImportDate(raw.startDate ?? '');
  if (!startDate) err('startDate', 'INVALID_DATE');
  const pw = normHeader(raw.payout);
  const payout = PAYOUT_WORDS.monthly.some((w) => normHeader(w) === pw) ? PAYOUT.MONTHLY : PAYOUT_WORDS.annual.some((w) => normHeader(w) === pw) ? PAYOUT.ANNUAL : null;
  if (!payout) err('payout', 'INVALID_PAYOUT');
  const tasfyaMonths = Number(normalizeDigits(raw.tasfya ?? '').replace(/[^\d]/g, ''));
  if (![6, 12].includes(tasfyaMonths)) err('tasfya', 'INVALID_TASFYA_PERIOD');
  const paidText = normalizeDigits(raw.paid ?? '');
  const paid = paidText === '' ? 0 : /^\d{1,2}$/.test(paidText) ? Number(paidText) : NaN;
  if (Number.isNaN(paid)) err('paid', 'INVALID_PAID_COUNT');

  let dueNow = [];
  if (!errors.length) {
    const deposit = { principal, ratePpm, startDate, payout, tasfyaMonths };
    // the date must belong to the cycle that is running today
    if (compareDates(startDate, today) > 0) err('startDate', 'IMPORT_DATE_IN_FUTURE');
    else {
      try { validateDepositTerms(deposit); } catch (e) { err('amount', e.code); }
      const [cycle] = buildCycles(deposit, { until: startDate });
      if (compareDates(cycle.endDate, today) <= 0) err('startDate', 'IMPORT_CYCLE_ALREADY_ENDED');
      dueNow = cycleInstallments(cycle, deposit, payoutDay).filter((i) => compareDates(i.dueDate, today) <= 0);
      if (!errors.length && paid > dueNow.length) err('paid', 'PAID_MORE_THAN_DUE');
    }
  }
  if (errors.length) return { value: null, errors };
  return { errors, value: { principal, ratePpm, startDate, payout, tasfyaMonths, paid, paidInstallments: dueNow.slice(0, paid), overdueInstallments: dueNow.slice(paid) } };
}

/** Phone side: names, phone and notes of one row (readable only on the phone) plus the terms above. */
export function normalizeImportRow(raw, opts) {
  const errors = [];
  const err = (field, code) => errors.push({ field, code });
  const name = String(raw.name ?? '').trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 120) err('name', 'INVALID_NAME');
  let phone = normalizePhone(raw.phone);
  if (phone && /^1\d{9}$/.test(phone)) phone = '0' + phone; // Egyptian mobile stored as a number in Excel loses its leading 0
  if (phone === undefined) err('phone', 'INVALID_PHONE');
  const investorNotes = String(raw.investorNotes ?? '').trim() || null;
  if (investorNotes && investorNotes.length > 2000) err('investorNotes', 'INVALID_NOTES');
  const depositNote = String(raw.depositNote ?? '').trim() || null;
  if (depositNote && depositNote.length > 500) err('depositNote', 'INVALID_NOTE');
  const terms = importTerms(raw, opts);
  if (raw.profitError) err('monthlyProfit', raw.profitError);
  errors.push(...terms.errors.filter((e) => !(raw.profitError && e.field === 'amount')));
  if (errors.length) return { value: null, errors };
  return { errors, value: { rowNo: Number.isSafeInteger(raw.rowNo) ? raw.rowNo : null, name, phone, investorNotes, depositNote, ...terms.value } };
}

/** Names compared ignoring extra spaces and the usual Arabic spelling variants. */
export const nameKey = (s) => String(s ?? '').trim().toLowerCase().replace(/[ً-ْٰـ]/g, '').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/\s+/g, ' ');

/**
 * Group valid rows into investors BY NAME (a phone number is optional and may be shared by several investors).
 * `existing`: active investors [{id, name, phone}] as decrypted on this phone.
 */
export function groupImportRows(values, existing = []) {
  const groups = new Map(); const errors = [];
  for (const v of values) {
    const key = nameKey(v.name);
    const g = groups.get(key);
    if (!g) {
      const same = existing.filter((x) => nameKey(x.name) === key);
      if (same.length > 1) { errors.push({ rowNo: v.rowNo, field: 'name', code: 'IMPORT_AMBIGUOUS_NAME' }); continue; }
      groups.set(key, { name: v.name, phone: v.phone, investorNotes: v.investorNotes, existing: same[0] ?? null, rows: [v] });
    } else {
      if (v.phone && g.phone && v.phone !== g.phone) errors.push({ rowNo: v.rowNo, field: 'phone', code: 'SAME_NAME_OTHER_PHONE' });
      g.phone ??= v.phone; g.investorNotes ??= v.investorNotes;
      g.rows.push(v);
    }
  }
  return { groups: [...groups.values()], errors };
}

/** The request sent to the server: grouped rows as raw cell text (the server validates the figures again itself). */
export function importRequest(groups, raws) {
  const byNo = new Map(raws.map((r) => [r.rowNo, r]));
  return groups.map((g) => ({
    ...(g.existing ? { investorId: g.existing.id } : { name: g.name, phone: g.phone, notes: g.investorNotes }),
    rows: g.rows.map((v) => { const r = byNo.get(v.rowNo); return { rowNo: v.rowNo, amount: r.amount, rate: r.rate, startDate: r.startDate, payout: r.payout, tasfya: r.tasfya, paid: r.paid, depositNote: v.depositNote }; }),
  }));
}
