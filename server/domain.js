// Business operations. Every exported mutating function must run inside db.tx() (the HTTP layer does it),
// so each operation is atomic and the two admins' writes are serialised.
import { randomId, sha256 } from './crypto.js';
import { normalizeImportRow, groupImportRows, MAX_IMPORT_ROWS } from '../shared/import.js';
import { appendAudit, currentFingerprint, canonical } from './audit.js';
import { MAX_AMOUNT } from '../shared/money.js';
import { isValidDate, compareDates, addMonths, addDays, todayIn } from '../shared/dates.js';
import {
  buildCycle, cycleOrdinary, cycleInstallments, installmentStatus, computeTasfya, settlementOutstanding,
  checkSettlementMovement, validateDepositTerms, accruedToDate, liquidityForecast, CASH_SIGN, CHANGE, RuleError,
} from '../shared/accounting.js';

export class AppError extends Error {
  constructor(code, status = 400, details) { super(code); this.code = code; this.status = status; this.details = details; }
}
const fail = (code, status = 400, details) => { throw new AppError(code, status, details); };

// ---------------------------------------------------------------- helpers
const columnsCache = new Map();
function columns(ctx, table) {
  if (!columnsCache.has(table)) columnsCache.set(table, ctx.q.all(`PRAGMA table_info(${table})`).map((c) => c.name));
  return columnsCache.get(table);
}
/** Insert a full row and record its exact snapshot in the audit log (action CREATE). */
function insert(ctx, table, row, { investorId, reason, refId } = {}) {
  const cols = columns(ctx, table);
  const full = Object.fromEntries(cols.map((c) => [c, row[c] ?? null]));
  ctx.q.run(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`, ...cols.map((c) => full[c]));
  audit(ctx, { action: 'CREATE', entityType: table, entityId: full[cols[0]], investorId, after: full, reason, refId });
  return full;
}
export function audit(ctx, e) {
  appendAudit(ctx.q, ctx.keys.audit, { at: ctx.nowIso, userId: ctx.user?.id ?? 'system', sessionId: ctx.session?.id, device: ctx.session?.device_label, ...e });
}
const requireText = (s, min, max, code) => {
  if (typeof s !== 'string' || s.trim().length < min || s.trim().length > max) fail(code);
  return s.trim();
};
/** Strict integer parsing for piasters: a bigint, a safe integer, or a string of digits (optional leading '-'). */
export function strictInt(v, code = 'INVALID_AMOUNT') {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v === 'string' && /^-?\d{1,20}$/.test(v)) return BigInt(v);
  return fail(code);
}
const requireAmount = (v) => {
  const a = strictInt(v);
  if (a <= 0n || a > MAX_AMOUNT) fail('INVALID_AMOUNT');
  return a;
};
/** Business (Cairo) date of a stored UTC timestamp. */
export const businessDateOf = (ctx, iso) => todayIn(ctx.tz ?? 'Africa/Cairo', new Date(iso));
const requireDate = (d, code = 'INVALID_DATE') => { if (!isValidDate(d)) fail(code); return d; };
const NOT_REVERSED = 'NOT EXISTS (SELECT 1 FROM ledger r WHERE r.reversal_of = l.id)';

function nextReceiptNo(ctx) {
  const r = ctx.q.get("SELECT value FROM meta WHERE key = 'receipt_seq'");
  const n = r ? BigInt(r.value) + 1n : 1n;
  ctx.q.run("INSERT INTO meta (key, value) VALUES ('receipt_seq', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", n.toString());
  return n;
}
function ledgerInsert(ctx, e) {
  const row = { id: randomId(), receipt_no: nextReceiptNo(ctx), created_at: ctx.nowIso, created_by: ctx.user.id, session_id: ctx.session?.id, ...e };
  try { return insert(ctx, 'ledger', row, { investorId: e.investor_id }); } catch (err) {
    if (/CYCLE_CLOSED/.test(err.message)) fail('CYCLE_CLOSED', 409);
    throw err;
  }
}

// ---------------------------------------------------------------- loaders (BigInt rows -> plain objects)
const mapDeposit = (r) => r && ({
  id: r.id, investorId: r.investor_id, principal: r.principal, ratePpm: r.rate_ppm, startDate: r.start_date,
  payout: r.payout, tasfyaMonths: Number(r.tasfya_months), note: r.note, createdAt: r.created_at, createdBy: r.created_by,
  cancelled: r.cancel_reason != null, cancelReason: r.cancel_reason ?? null,
});
const mapCycle = (r) => ({
  id: r.id, depositId: r.deposit_id, no: Number(r.no), startOffset: Number(r.start_offset), startDate: r.start_date,
  endDate: r.end_date, months: Number(r.months), principal: r.principal, ratePpm: r.rate_ppm,
});
const DEPOSIT_SQL = 'SELECT d.*, c.reason AS cancel_reason FROM deposits d LEFT JOIN deposit_cancellations c ON c.deposit_id = d.id';

export function getDeposit(ctx, id) { return mapDeposit(ctx.q.get(`${DEPOSIT_SQL} WHERE d.id = ?`, id)); }
function getCycles(ctx, depositId) { return ctx.q.all('SELECT * FROM cycles WHERE deposit_id = ? ORDER BY no', depositId).map(mapCycle); }
function activeChanges(ctx, depositId) {
  return ctx.q.all(`SELECT t.* FROM term_changes t WHERE t.deposit_id = ? AND NOT EXISTS (SELECT 1 FROM term_change_cancellations x WHERE x.term_change_id = t.id) ORDER BY t.created_at`, depositId)
    .map((r) => ({ id: r.id, depositId: r.deposit_id, effectiveCycleNo: Number(r.effective_cycle_no), type: r.type, ratePpm: r.rate_ppm, amount: r.amount, reason: r.reason, createdAt: r.created_at, createdBy: r.created_by }));
}
function activeClosure(ctx, cycleId) {
  const r = ctx.q.get('SELECT c.* FROM closures c WHERE c.cycle_id = ? AND NOT EXISTS (SELECT 1 FROM closure_reversals x WHERE x.closure_id = c.id) ORDER BY c.created_at DESC LIMIT 1', cycleId);
  return r && { id: r.id, cycleId: r.cycle_id, workValue: r.work_value, settlement: r.settlement, figures: JSON.parse(r.figures_json), createdAt: r.created_at, createdBy: r.created_by };
}
function netSum(ctx, where, ...params) {
  return ctx.q.get(`SELECT COALESCE(SUM(l.amount), 0) AS s FROM ledger l WHERE ${where} AND ${NOT_REVERSED}`, ...params).s;
}
function profitPaidByInstallment(ctx, cycleId) {
  const m = new Map();
  for (const r of ctx.q.all(`SELECT l.installment_no AS n, SUM(l.amount) AS s FROM ledger l WHERE l.cycle_id = ? AND l.kind = 'PROFIT' AND ${NOT_REVERSED} GROUP BY l.installment_no`, cycleId)) m.set(Number(r.n), r.s);
  return m;
}

// ---------------------------------------------------------------- cycles (opened automatically, D-02)
/** Create every cycle whose start has been reached. Idempotent. */
export function ensureCycles(ctx, deposit) {
  if (deposit.cancelled) return getCycles(ctx, deposit.id);
  const cycles = getCycles(ctx, deposit.id);
  const changes = activeChanges(ctx, deposit.id);
  const add = (c) => {
    const row = { id: randomId(), deposit_id: deposit.id, no: c.no, start_offset: c.startOffset, start_date: c.startDate, end_date: c.endDate, months: c.months, principal: c.principal, rate_ppm: c.ratePpm, created_at: ctx.nowIso };
    insert(ctx, 'cycles', row, { investorId: deposit.investorId });
    cycles.push(mapCycle(row));
  };
  if (!cycles.length) add(buildCycle(deposit, null));
  for (let guard = 0; guard < 1000; guard++) {
    const last = cycles.at(-1);
    if (compareDates(last.endDate, ctx.today) > 0) break;
    const next = buildCycle(deposit, last, changes.filter((c) => c.effectiveCycleNo === last.no + 1));
    if (!next) break; // full withdrawal: the deposit ends
    add(next);
  }
  return cycles;
}
export function ensureAllCycles(ctx) {
  for (const r of ctx.q.all(`${DEPOSIT_SQL} WHERE c.deposit_id IS NULL`)) ensureCycles(ctx, mapDeposit(r));
}

// ---------------------------------------------------------------- investors
export function createInvestor(ctx, { name, phone, notes }) {
  const row = { id: randomId(), name: requireText(name, 2, 120, 'INVALID_NAME'), phone: normPhone(phone), notes: notes ? requireText(notes, 0, 2000, 'INVALID_NOTES') : null, archived_at: null, created_at: ctx.nowIso, created_by: ctx.user.id, version: 1 };
  if (row.phone && ctx.q.get('SELECT id FROM investors WHERE phone = ? AND archived_at IS NULL', row.phone)) fail('PHONE_EXISTS', 409);
  ctx.q.run('INSERT INTO investors (id, name, phone, notes, archived_at, created_at, created_by, version) VALUES (?,?,?,?,?,?,?,?)', row.id, row.name, row.phone, row.notes, null, row.created_at, row.created_by, 1);
  audit(ctx, { action: 'INVESTOR_CREATE', entityType: 'investors', entityId: row.id, investorId: row.id, after: { ...row, _fp: currentFingerprint(ctx.q, ctx.keys.audit, 'investors', row.id) } });
  return row;
}
function normPhone(p) {
  if (p == null || p === '') return null;
  const s = String(p).replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[\s\-()]/g, '');
  if (!/^\+?\d{6,15}$/.test(s)) fail('INVALID_PHONE');
  return s;
}
function getInvestorRow(ctx, id) { const r = ctx.q.get('SELECT * FROM investors WHERE id = ?', id); if (!r) fail('NOT_FOUND', 404); return r; }
export function updateInvestor(ctx, id, { name, phone, notes, version }) {
  const before = getInvestorRow(ctx, id);
  if (strictInt(version ?? -1, 'INVALID_VERSION') !== before.version) fail('STALE_VERSION', 409); // optimistic concurrency, never last-write-wins
  // a field that is not sent keeps its value (only an explicit null or '' clears it)
  const after = {
    name: requireText(name === undefined ? before.name : name, 2, 120, 'INVALID_NAME'),
    phone: phone === undefined ? before.phone : normPhone(phone),
    notes: notes === undefined ? before.notes : notes ? requireText(notes, 0, 2000, 'INVALID_NOTES') : null,
  };
  if (after.phone && ctx.q.get('SELECT id FROM investors WHERE phone = ? AND archived_at IS NULL AND id <> ?', after.phone, id)) fail('PHONE_EXISTS', 409);
  ctx.q.run('UPDATE investors SET name = ?, phone = ?, notes = ?, version = version + 1 WHERE id = ? AND version = ?', after.name, after.phone, after.notes, id, before.version);
  audit(ctx, { action: 'INVESTOR_UPDATE', entityType: 'investors', entityId: id, investorId: id, before: { name: before.name, phone: before.phone, notes: before.notes }, after: { ...after, _fp: currentFingerprint(ctx.q, ctx.keys.audit, 'investors', id) } });
  return ctx.q.get('SELECT * FROM investors WHERE id = ?', id);
}
export function setInvestorArchived(ctx, id, archived, reason) {
  const inv = getInvestorRow(ctx, id);
  reason = requireText(reason ?? '', 3, 500, 'REASON_REQUIRED');
  if (archived) {
    if (inv.archived_at) fail('ALREADY_ARCHIVED', 409);
    const s = investorSnapshot(ctx, id);
    if (s.deposits.some((d) => d.status === 'active' || d.status === 'scheduled')) fail('HAS_ACTIVE_DEPOSITS', 409);
    if (s.deposits.some((d) => d.status !== 'cancelled' && d.cycles.some((c) => c.state === 'awaiting_tasfya'))) fail('HAS_PENDING_TASFYA', 409);
    if (s.totals.owedToInvestor > 0n || s.totals.owedByInvestor > 0n) fail('HAS_OPEN_BALANCES', 409);
  } else {
    if (!inv.archived_at) fail('NOT_ARCHIVED', 409);
    if (inv.phone && ctx.q.get('SELECT id FROM investors WHERE phone = ? AND archived_at IS NULL AND id <> ?', inv.phone, id)) fail('PHONE_EXISTS', 409);
  }
  ctx.q.run('UPDATE investors SET archived_at = ?, version = version + 1 WHERE id = ?', archived ? ctx.nowIso : null, id);
  audit(ctx, { action: archived ? 'INVESTOR_ARCHIVE' : 'INVESTOR_UNARCHIVE', entityType: 'investors', entityId: id, investorId: id, reason, after: { _fp: currentFingerprint(ctx.q, ctx.keys.audit, 'investors', id) } });
}

// ---------------------------------------------------------------- deposits
export function createDeposit(ctx, { investorId, principal, ratePpm, startDate, payout, tasfyaMonths, receivedDate, method, note }) {
  const inv = getInvestorRow(ctx, investorId);
  if (inv.archived_at) fail('INVESTOR_ARCHIVED', 409);
  const terms = { principal: requireAmount(principal), ratePpm: strictInt(ratePpm ?? 0, 'INVALID_RATE'), startDate: requireDate(startDate), payout, tasfyaMonths: Number(tasfyaMonths) };
  try { validateDepositTerms(terms); } catch (e) { fail(e.code ?? 'INVALID_TERMS'); }
  if (compareDates(terms.startDate, addMonths(ctx.today, 12)) > 0) fail('START_TOO_FAR');
  const recv = requireDate(receivedDate ?? terms.startDate);
  if (compareDates(recv, ctx.today) > 0) fail('DATE_IN_FUTURE');
  const row = { id: randomId(), investor_id: investorId, principal: terms.principal, rate_ppm: terms.ratePpm, start_date: terms.startDate, payout: terms.payout, tasfya_months: terms.tasfyaMonths, note: note ? requireText(note, 0, 500, 'INVALID_NOTE') : null, created_at: ctx.nowIso, created_by: ctx.user.id };
  insert(ctx, 'deposits', row, { investorId });
  const batch = randomId();
  const entry = ledgerInsert(ctx, { batch_id: batch, kind: 'CAPITAL_IN', investor_id: investorId, deposit_id: row.id, amount: terms.principal, business_date: recv, method: method ?? null, note: row.note });
  ensureCycles(ctx, getDeposit(ctx, row.id));
  return { deposit: row, receiptNo: entry.receipt_no, batchId: batch };
}

/** Cancel a deposit entered by mistake (e.g. 500,000 instead of 50,000). Kept in history; capital entry reversed. */
export function cancelDeposit(ctx, depositId, reason) {
  const d = getDeposit(ctx, depositId) ?? fail('NOT_FOUND', 404);
  if (d.cancelled) fail('ALREADY_CANCELLED', 409);
  reason = requireText(reason ?? '', 3, 500, 'REASON_REQUIRED');
  const other = ctx.q.get(`SELECT COUNT(*) AS n FROM ledger l WHERE l.deposit_id = ? AND l.kind NOT IN ('CAPITAL_IN','REVERSAL') AND ${NOT_REVERSED}`, depositId).n;
  if (other > 0n) fail('DEPOSIT_HAS_PAYMENTS', 409);
  if (ctx.q.get('SELECT 1 AS x FROM closures c JOIN cycles y ON y.id = c.cycle_id WHERE y.deposit_id = ? AND NOT EXISTS (SELECT 1 FROM closure_reversals r WHERE r.closure_id = c.id)', depositId)) fail('DEPOSIT_HAS_CLOSURES', 409);
  if (activeChanges(ctx, depositId).length) fail('DEPOSIT_HAS_CHANGES', 409);
  insert(ctx, 'deposit_cancellations', { deposit_id: depositId, reason, created_at: ctx.nowIso, created_by: ctx.user.id }, { investorId: d.investorId });
  const cap = ctx.q.get(`SELECT * FROM ledger l WHERE l.deposit_id = ? AND l.kind = 'CAPITAL_IN' AND ${NOT_REVERSED}`, depositId);
  if (cap) ledgerInsert(ctx, { batch_id: randomId(), kind: 'REVERSAL', reversal_of: cap.id, investor_id: d.investorId, deposit_id: depositId, amount: cap.amount, business_date: ctx.today, note: reason });
}

/** Schedule a rate change or a capital withdrawal at the end of the current cycle (D-03, D-04). */
export function addTermChange(ctx, depositId, { type, ratePpm, amount, reason }) {
  const d = getDeposit(ctx, depositId) ?? fail('NOT_FOUND', 404);
  if (d.cancelled) fail('DEPOSIT_CANCELLED', 409);
  reason = requireText(reason ?? '', 3, 500, 'REASON_REQUIRED');
  if (!Object.values(CHANGE).includes(type)) fail('INVALID_CHANGE');
  const cycles = ensureCycles(ctx, d);
  const last = cycles.at(-1);
  const st = depositStatus(ctx, d, cycles);
  if (st === 'ended') fail('DEPOSIT_ENDED', 409);
  const no = last.no + 1;
  const existing = activeChanges(ctx, depositId).filter((c) => c.effectiveCycleNo === no);
  if (type === CHANGE.WITHDRAW_FULL ? existing.length : existing.some((c) => c.type === CHANGE.WITHDRAW_FULL)) fail('CONFLICTING_CHANGES', 409);
  if (type === CHANGE.WITHDRAW_PARTIAL && existing.some((c) => c.type === CHANGE.WITHDRAW_PARTIAL && c.amount === strictInt(amount))) fail('DUPLICATE_CHANGE', 409);
  const change = { id: randomId(), deposit_id: depositId, effective_cycle_no: no, type, rate_ppm: type === CHANGE.RATE ? strictInt(ratePpm ?? 0, 'INVALID_RATE') : null, amount: type === CHANGE.WITHDRAW_PARTIAL ? requireAmount(amount) : null, reason, created_at: ctx.nowIso, created_by: ctx.user.id };
  if (type === CHANGE.RATE && (change.rate_ppm <= 0n || change.rate_ppm > 1_000_000n)) fail('INVALID_RATE');
  try { buildCycle(d, last, [...existing, { effectiveCycleNo: no, type, ratePpm: change.rate_ppm, amount: change.amount }]); } catch (e) { fail(e.code ?? 'INVALID_CHANGE'); }
  insert(ctx, 'term_changes', change, { investorId: d.investorId });
  return { change, effectiveDate: last.endDate };
}
export function cancelTermChange(ctx, changeId, reason) {
  const t = ctx.q.get('SELECT * FROM term_changes WHERE id = ?', changeId) ?? fail('NOT_FOUND', 404);
  if (ctx.q.get('SELECT 1 AS x FROM term_change_cancellations WHERE term_change_id = ?', changeId)) fail('ALREADY_CANCELLED', 409);
  reason = requireText(reason ?? '', 3, 500, 'REASON_REQUIRED');
  const d = getDeposit(ctx, t.deposit_id);
  const cycles = ensureCycles(ctx, d);
  if (cycles.at(-1).no >= Number(t.effective_cycle_no) || compareDates(cycles.at(-1).endDate, ctx.today) <= 0) fail('CHANGE_ALREADY_APPLIED', 409);
  insert(ctx, 'term_change_cancellations', { term_change_id: changeId, reason, created_at: ctx.nowIso, created_by: ctx.user.id }, { investorId: d.investorId });
}

function depositStatus(ctx, d, cycles) {
  if (d.cancelled) return 'cancelled';
  if (compareDates(d.startDate, ctx.today) > 0) return 'scheduled';
  const last = cycles.at(-1);
  if (compareDates(last.endDate, ctx.today) <= 0) return 'ended'; // ensureCycles stopped: full withdrawal reached
  return 'active';
}

// ---------------------------------------------------------------- snapshots (all figures derived from records)
function withdrawalObligations(ctx, d, cycles, changes) {
  const out = [];
  for (const c of changes.filter((x) => x.type !== CHANGE.RATE)) {
    const before = cycles.find((y) => y.no === c.effectiveCycleNo - 1);
    if (!before) continue;
    const applied = compareDates(before.endDate, ctx.today) <= 0;
    const amount = c.type === CHANGE.WITHDRAW_FULL ? before.principal : c.amount;
    const paid = netSum(ctx, "l.kind = 'CAPITAL_OUT' AND l.term_change_id = ?", c.id);
    out.push({ termChangeId: c.id, type: c.type, dueDate: before.endDate, applied, amount, paid, outstanding: amount - paid });
  }
  return out;
}

export function depositSnapshot(ctx, d) {
  const cycles = ensureCycles(ctx, d);
  const changes = activeChanges(ctx, d.id);
  const status = depositStatus(ctx, d, cycles);
  const cyc = cycles.map((c) => {
    const closure = activeClosure(ctx, c.id);
    const paidMap = profitPaidByInstallment(ctx, c.id);
    const profitPaid = [...paidMap.values()].reduce((s, x) => s + x, 0n);
    const ord = cycleOrdinary(c);
    const ended = compareDates(c.endDate, ctx.today) <= 0;
    let settlement = null;
    if (closure) {
      const payouts = netSum(ctx, "l.kind = 'SETTLEMENT_PAYOUT' AND l.cycle_id = ?", c.id);
      const refunds = netSum(ctx, "l.kind = 'SETTLEMENT_REFUND' AND l.cycle_id = ?", c.id);
      settlement = { amount: closure.settlement, payouts, refunds, outstanding: settlementOutstanding(closure.settlement, payouts, refunds) };
    }
    return {
      ...c, ordinaryMonthly: ord.monthly, ordinaryTotal: ord.total, profitPaid, ended,
      state: closure ? 'closed' : ended ? 'awaiting_tasfya' : compareDates(c.startDate, ctx.today) > 0 ? 'future' : 'open',
      accrued: accruedToDate(c, d, ctx.today),
      installments: closure ? [] : installmentStatus(cycleInstallments(c, d), paidMap, ctx.today),
      closure, settlement,
    };
  });
  const current = status === 'cancelled' ? null : cyc.at(-1);
  return {
    ...d, status, cycles: cyc, changes, currentCycle: current,
    withdrawals: d.cancelled ? [] : withdrawalObligations(ctx, d, cycles, changes),
    activePrincipal: status === 'active' ? current.principal : 0n,
    monthlyProfit: status === 'active' ? current.ordinaryMonthly : 0n,
  };
}

export function investorSnapshot(ctx, investorId) {
  const inv = getInvestorRow(ctx, investorId);
  const deposits = ctx.q.all(`${DEPOSIT_SQL} WHERE d.investor_id = ? ORDER BY d.start_date, d.created_at`, investorId).map(mapDeposit).map((d) => depositSnapshot(ctx, d));
  const totals = { activePrincipal: 0n, monthlyProfit: 0n, dueNow: 0n, owedToInvestor: 0n, owedByInvestor: 0n };
  for (const d of deposits) {
    totals.activePrincipal += d.activePrincipal; totals.monthlyProfit += d.monthlyProfit;
    for (const c of d.cycles) {
      for (const i of c.installments) if (i.status.includes('overdue')) totals.dueNow += i.remaining;
      if (c.settlement) { if (c.settlement.outstanding > 0n) totals.owedToInvestor += c.settlement.outstanding; else totals.owedByInvestor += -c.settlement.outstanding; }
    }
    for (const w of d.withdrawals) if (w.applied && w.outstanding > 0n) totals.owedToInvestor += w.outstanding;
  }
  totals.owedToInvestor += totals.dueNow;
  return { investor: inv, deposits, totals };
}

export function listInvestors(ctx, { q: search, status } = {}) {
  let rows = ctx.q.all('SELECT * FROM investors ORDER BY name');
  if (status === 'archived') rows = rows.filter((r) => r.archived_at); else if (status !== 'all') rows = rows.filter((r) => !r.archived_at);
  if (search) {
    const s = String(search).trim().toLowerCase().replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي');
    const norm = (x) => String(x ?? '').toLowerCase().replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي');
    rows = rows.filter((r) => norm(r.name).includes(s) || String(r.phone ?? '').includes(s.replace(/\D/g, '') || '\u0000'));
  }
  return rows.map((r) => { const s = investorSnapshot(ctx, r.id); return { ...r, totals: s.totals, depositCount: s.deposits.filter((d) => d.status !== 'cancelled').length }; });
}

// ---------------------------------------------------------------- payments
/**
 * Record one or more money movements in a single atomic batch (grouped payment for one investor).
 * Every item is checked against what is still owed *inside the transaction*, so if both admins try to
 * pay the same installment, the second is refused (ALREADY_PAID / EXCEEDS_REMAINING) instead of duplicated.
 */
export function recordPayments(ctx, { items, businessDate, method, note }) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 100) fail('INVALID_ITEMS');
  const date = requireDate(businessDate);
  if (compareDates(date, ctx.today) > 0) fail('DATE_IN_FUTURE');
  if (method != null && (typeof method !== 'string' || method.length > 40)) fail('INVALID_METHOD');
  if (note != null && typeof note !== 'string') fail('INVALID_NOTE');
  const batch = randomId();
  const out = [];
  for (const it of items) {
    const amount = requireAmount(it.amount);
    const d = getDeposit(ctx, it.depositId) ?? fail('NOT_FOUND', 404);
    if (d.cancelled) fail('DEPOSIT_CANCELLED', 409);
    if (compareDates(date, d.startDate) < 0) fail('DATE_BEFORE_DEPOSIT');
    const cycles = ensureCycles(ctx, d);
    const base = { batch_id: batch, investor_id: d.investorId, deposit_id: d.id, amount, business_date: date, method: method ?? null, note: note ? String(note).slice(0, 500) : null };
    if (it.kind === 'PROFIT') {
      const c = cycles.find((x) => x.no === Number(it.cycleNo)) ?? fail('NOT_FOUND', 404);
      if (activeClosure(ctx, c.id)) fail('CYCLE_CLOSED', 409);
      if (compareDates(date, c.startDate) < 0) fail('DATE_BEFORE_CYCLE');
      const inst = cycleInstallments(c, d).find((x) => x.no === Number(it.installmentNo)) ?? fail('NOT_FOUND', 404);
      const paid = profitPaidByInstallment(ctx, c.id).get(inst.no) ?? 0n;
      const remaining = inst.amount - paid;
      if (remaining <= 0n) fail('ALREADY_PAID', 409, { installmentNo: inst.no });
      if (amount > remaining) fail('EXCEEDS_REMAINING', 409, { remaining: remaining.toString() });
      out.push(ledgerInsert(ctx, { ...base, kind: 'PROFIT', cycle_id: c.id, installment_no: inst.no }));
    } else if (it.kind === 'SETTLEMENT_PAYOUT' || it.kind === 'SETTLEMENT_REFUND') {
      const c = cycles.find((x) => x.no === Number(it.cycleNo)) ?? fail('NOT_FOUND', 404);
      const cl = activeClosure(ctx, c.id) ?? fail('CYCLE_NOT_CLOSED', 409);
      if (compareDates(date, businessDateOf(ctx, cl.createdAt)) < 0) fail('DATE_BEFORE_TASFYA');
      const outstanding = settlementOutstanding(cl.settlement, netSum(ctx, "l.kind = 'SETTLEMENT_PAYOUT' AND l.cycle_id = ?", c.id), netSum(ctx, "l.kind = 'SETTLEMENT_REFUND' AND l.cycle_id = ?", c.id));
      try { checkSettlementMovement(outstanding, it.kind, amount); } catch (e) { if (e instanceof RuleError) fail(e.code, 409, e.details && { outstanding: String(e.details.outstanding) }); throw e; }
      out.push(ledgerInsert(ctx, { ...base, kind: it.kind, cycle_id: c.id }));
    } else if (it.kind === 'CAPITAL_OUT') {
      const w = withdrawalObligations(ctx, d, cycles, activeChanges(ctx, d.id)).find((x) => x.termChangeId === it.termChangeId) ?? fail('NOT_FOUND', 404);
      if (!w.applied) fail('WITHDRAWAL_NOT_DUE', 409);
      if (compareDates(date, w.dueDate) < 0) fail('DATE_BEFORE_WITHDRAWAL');
      if (w.outstanding <= 0n) fail('ALREADY_PAID', 409);
      if (amount > w.outstanding) fail('EXCEEDS_REMAINING', 409, { remaining: w.outstanding.toString() });
      out.push(ledgerInsert(ctx, { ...base, kind: 'CAPITAL_OUT', term_change_id: w.termChangeId }));
    } else fail('INVALID_KIND');
  }
  return { batchId: batch, entries: out };
}

export function recordCash(ctx, { kind, amount, businessDate, note }) {
  if (kind !== 'CASH_IN' && kind !== 'CASH_OUT') fail('INVALID_KIND');
  const date = requireDate(businessDate);
  if (compareDates(date, ctx.today) > 0) fail('DATE_IN_FUTURE');
  return ledgerInsert(ctx, { batch_id: randomId(), kind, amount: requireAmount(amount), business_date: date, note: requireText(note ?? '', 3, 500, 'NOTE_REQUIRED') });
}

/** Traceable correction: a REVERSAL row cancels the original's effect; both stay in history. */
export function reverseEntry(ctx, entryId, reason) {
  reason = requireText(reason ?? '', 3, 500, 'REASON_REQUIRED');
  const e = ctx.q.get('SELECT * FROM ledger WHERE id = ?', entryId) ?? fail('NOT_FOUND', 404);
  if (e.kind === 'REVERSAL') fail('CANNOT_REVERSE_REVERSAL', 409);
  if (e.kind === 'CAPITAL_IN') fail('USE_DEPOSIT_CANCEL', 409);
  if (ctx.q.get('SELECT 1 AS x FROM ledger WHERE reversal_of = ?', entryId)) fail('ALREADY_REVERSED', 409);
  return ledgerInsert(ctx, { batch_id: randomId(), kind: 'REVERSAL', reversal_of: e.id, investor_id: e.investor_id, deposit_id: e.deposit_id, cycle_id: e.cycle_id, installment_no: e.installment_no, term_change_id: e.term_change_id, amount: e.amount, business_date: ctx.today, note: reason });
}

// ---------------------------------------------------------------- Tasfya
function cycleForClose(ctx, cycleId) {
  const c = ctx.q.get('SELECT * FROM cycles WHERE id = ?', cycleId) ?? fail('NOT_FOUND', 404);
  const cycle = mapCycle(c);
  const d = getDeposit(ctx, cycle.depositId);
  if (d.cancelled) fail('DEPOSIT_CANCELLED', 409);
  return { cycle, d };
}
export function previewTasfya(ctx, cycleId, workValue) {
  const { cycle, d } = cycleForClose(ctx, cycleId);
  const paid = [...profitPaidByInstallment(ctx, cycle.id).values()].reduce((s, x) => s + x, 0n);
  const wv = strictInt(workValue, 'INVALID_WORK_VALUE');
  try { return { cycle, deposit: d, figures: computeTasfya(cycle, wv, paid) }; } catch (e) { fail(e.code ?? 'INVALID'); }
}
/**
 * Close a cycle. `expectedSettlement` is what the admin saw on the confirmation screen; if anything changed
 * meanwhile (e.g. the other admin recorded a payment), the close is refused and must be re-confirmed.
 */
export function closeTasfya(ctx, cycleId, { workValue, expectedSettlement }) {
  const { cycle, deposit: d, figures } = previewTasfya(ctx, cycleId, workValue);
  if (compareDates(cycle.endDate, ctx.today) > 0) fail('CYCLE_NOT_ENDED', 409);
  if (activeClosure(ctx, cycle.id)) fail('ALREADY_CLOSED', 409);
  if (cycle.no > 1) {
    const prev = ctx.q.get('SELECT id FROM cycles WHERE deposit_id = ? AND no = ?', d.id, cycle.no - 1);
    if (!activeClosure(ctx, prev.id)) fail('PREVIOUS_CYCLE_OPEN', 409);
  }
  if (expectedSettlement === undefined || strictInt(expectedSettlement, 'INVALID_AMOUNT') !== figures.settlement) fail('FIGURES_CHANGED', 409, { settlement: figures.settlement.toString() });
  const row = { id: randomId(), cycle_id: cycle.id, work_value: figures.workValue, settlement: figures.settlement, figures_json: JSON.stringify(figures, (_, v) => (typeof v === 'bigint' ? v.toString() : v)), created_at: ctx.nowIso, created_by: ctx.user.id };
  insert(ctx, 'closures', row, { investorId: d.investorId });
  ctx.afterCommit?.push('backup:after-tasfya');
  return { closure: row, figures };
}
/** Explicit, traced correction of a closed Tasfya. Only the latest closed cycle of a deposit can be reopened. */
export function reverseTasfya(ctx, closureId, reason) {
  reason = requireText(reason ?? '', 10, 500, 'REASON_REQUIRED_LONG');
  const cl = ctx.q.get('SELECT * FROM closures WHERE id = ?', closureId) ?? fail('NOT_FOUND', 404);
  if (ctx.q.get('SELECT 1 AS x FROM closure_reversals WHERE closure_id = ?', closureId)) fail('ALREADY_REVERSED', 409);
  const { cycle, d } = cycleForClose(ctx, cl.cycle_id);
  const next = ctx.q.get('SELECT id FROM cycles WHERE deposit_id = ? AND no = ?', d.id, cycle.no + 1);
  if (next && activeClosure(ctx, next.id)) fail('LATER_CYCLE_CLOSED', 409);
  // Settlement money already paid or received belongs to this closure. Reopening it while those movements stand
  // would let the same money be owed again (red-team RT-06): they must be reversed first, with their own reason.
  const moved = netSum(ctx, "l.kind IN ('SETTLEMENT_PAYOUT','SETTLEMENT_REFUND') AND l.cycle_id = ?", cycle.id);
  if (moved !== 0n) fail('SETTLEMENT_MOVEMENTS_EXIST', 409);
  insert(ctx, 'closure_reversals', { closure_id: closureId, reason, created_at: ctx.nowIso, created_by: ctx.user.id }, { investorId: d.investorId });
}

// ---------------------------------------------------------------- portfolio views
export function portfolio(ctx) {
  ensureAllCycles(ctx);
  const investors = new Map(ctx.q.all('SELECT id, name, phone, archived_at FROM investors').map((r) => [r.id, r]));
  const deposits = ctx.q.all(`${DEPOSIT_SQL} ORDER BY d.start_date`).map(mapDeposit).map((d) => ({ ...depositSnapshot(ctx, d), investor: investors.get(d.investorId) }));
  return { deposits, cash: cashBalance(ctx) };
}

export function cashBalance(ctx) {
  let bal = 0n;
  for (const r of ctx.q.all('SELECT l.kind, l.amount, o.kind AS orig FROM ledger l LEFT JOIN ledger o ON o.id = l.reversal_of')) {
    bal += r.kind === 'REVERSAL' ? -CASH_SIGN[r.orig] * r.amount : CASH_SIGN[r.kind] * r.amount;
  }
  return bal;
}

/** Everything owed / receivable, for the payments screen and the forecast. */
export function obligations(ctx, pf = portfolio(ctx), { horizonMonths = 12 } = {}) {
  const items = [];
  const horizonEnd = addMonths(ctx.today, horizonMonths);
  for (const d of pf.deposits) {
    if (d.status === 'cancelled') continue;
    const who = { investorId: d.investorId, investorName: d.investor?.name, phone: d.investor?.phone, depositId: d.id, depositPrincipal: d.principal, depositStart: d.startDate };
    for (const c of d.cycles) {
      for (const i of c.installments) if (i.remaining > 0n) items.push({ ...who, category: 'PROFIT_DUE', kind: 'PROFIT', cycleNo: c.no, installmentNo: i.no, dueDate: i.dueDate, amount: i.remaining, status: i.status });
      if (c.state === 'awaiting_tasfya' || c.state === 'open') if (compareDates(c.endDate, horizonEnd) <= 0) items.push({ ...who, category: 'TASFYA_PENDING', cycleNo: c.no, cycleId: c.id, dueDate: c.endDate, amount: 0n, overdue: c.state === 'awaiting_tasfya' });
      if (c.settlement && c.settlement.outstanding !== 0n) {
        const pay = c.settlement.outstanding > 0n;
        items.push({ ...who, category: pay ? 'SETTLEMENT_PAYABLE' : 'REFUND_RECEIVABLE', kind: pay ? 'SETTLEMENT_PAYOUT' : 'SETTLEMENT_REFUND', cycleNo: c.no, dueDate: businessDateOf(ctx, c.closure.createdAt), amount: pay ? c.settlement.outstanding : -c.settlement.outstanding });
      }
    }
    for (const w of d.withdrawals) if (w.outstanding > 0n) items.push({ ...who, category: 'CAPITAL_WITHDRAWAL', kind: 'CAPITAL_OUT', termChangeId: w.termChangeId, dueDate: w.dueDate, amount: w.outstanding, scheduled: !w.applied });
    // Projected future cycles inside the horizon (agreed terms; pending changes applied).
    if (d.status === 'active' || d.status === 'scheduled') {
      let prev = d.cycles.at(-1);
      for (let guard = 0; guard < 30 && compareDates(prev.endDate, horizonEnd) < 0; guard++) {
        const next = buildCycle(d, prev, d.changes.filter((c) => c.effectiveCycleNo === prev.no + 1));
        if (!next) break;
        for (const i of cycleInstallments(next, d)) if (compareDates(i.dueDate, horizonEnd) <= 0) items.push({ ...who, category: 'PROFIT_DUE', projected: true, cycleNo: next.no, installmentNo: i.no, dueDate: i.dueDate, amount: i.amount, status: 'upcoming' });
        if (compareDates(next.endDate, horizonEnd) <= 0) items.push({ ...who, category: 'TASFYA_PENDING', projected: true, cycleNo: next.no, dueDate: next.endDate, amount: 0n });
        prev = next;
      }
    }
  }
  return items.sort((a, b) => compareDates(a.dueDate, b.dueDate));
}

export function forecast(ctx) {
  const pf = portfolio(ctx);
  const items = obligations(ctx, pf);
  const f = liquidityForecast(items, pf.cash, ctx.today);
  let accruedNotDue = 0n;
  for (const d of pf.deposits) for (const c of d.cycles) {
    if (c.state !== 'open') continue;
    const dueSoFar = c.installments.filter((i) => compareDates(i.dueDate, ctx.today) <= 0).reduce((s, i) => s + i.amount, 0n);
    if (c.accrued > dueSoFar) accruedNotDue += c.accrued - dueSoFar;
  }
  return { ...f, accruedNotDue };
}

export function dashboard(ctx) {
  const pf = portfolio(ctx);
  const items = obligations(ctx, pf, { horizonMonths: 2 });
  const active = pf.deposits.filter((d) => d.status === 'active');
  const in7 = items.filter((i) => i.category === 'PROFIT_DUE' && compareDates(i.dueDate, ctx.today) > 0 && compareDates(i.dueDate, addDays(ctx.today, 7)) <= 0);
  const sum = (arr) => arr.reduce((s, x) => s + x.amount, 0n);
  return {
    today: ctx.today,
    activeCapital: active.reduce((s, d) => s + d.activePrincipal, 0n),
    monthlyProfit: active.reduce((s, d) => s + d.monthlyProfit, 0n),
    activeInvestors: new Set(active.map((d) => d.investorId)).size,
    overdue: { amount: sum(items.filter((i) => i.category === 'PROFIT_DUE' && i.status?.includes('overdue'))), count: items.filter((i) => i.category === 'PROFIT_DUE' && i.status?.includes('overdue')).length },
    dueNext7: { amount: sum(in7), count: in7.length },
    settlementsPayable: sum(items.filter((i) => i.category === 'SETTLEMENT_PAYABLE')),
    withdrawalsDue: sum(items.filter((i) => i.category === 'CAPITAL_WITHDRAWAL' && !i.scheduled)),
    refundsReceivable: sum(items.filter((i) => i.category === 'REFUND_RECEIVABLE')),
    tasfyaAwaiting: items.filter((i) => i.category === 'TASFYA_PENDING' && i.overdue).length,
    tasfyaNext30: items.filter((i) => i.category === 'TASFYA_PENDING' && !i.overdue && compareDates(i.dueDate, addDays(ctx.today, 30)) <= 0).length,
    cash: pf.cash,
  };
}

export function cashRegister(ctx, { from, to } = {}) {
  const rows = ctx.q.all(`SELECT l.*, o.kind AS orig_kind, i.name AS investor_name FROM ledger l LEFT JOIN ledger o ON o.id = l.reversal_of LEFT JOIN investors i ON i.id = l.investor_id ORDER BY l.business_date, l.receipt_no`);
  let bal = 0n;
  const out = [];
  for (const r of rows) {
    const signed = r.kind === 'REVERSAL' ? -CASH_SIGN[r.orig_kind] * r.amount : CASH_SIGN[r.kind] * r.amount;
    bal += signed;
    if ((from && r.business_date < from) || (to && r.business_date > to)) continue;
    out.push({ ...r, signed, balance: bal, reversed: false });
  }
  const reversed = new Set(rows.filter((r) => r.reversal_of).map((r) => r.reversal_of));
  for (const r of out) r.reversed = reversed.has(r.id);
  return { entries: out, balance: bal };
}

export function periodReport(ctx, from, to) {
  requireDate(from); requireDate(to);
  if (compareDates(from, to) > 0) fail('INVALID_RANGE');
  const sums = {};
  for (const r of ctx.q.all('SELECT l.kind, l.amount, o.kind AS orig FROM ledger l LEFT JOIN ledger o ON o.id = l.reversal_of WHERE l.business_date BETWEEN ? AND ?', from, to)) {
    const k = r.kind === 'REVERSAL' ? r.orig : r.kind;
    sums[k] = (sums[k] ?? 0n) + (r.kind === 'REVERSAL' ? -r.amount : r.amount);
  }
  const closures = ctx.q.all(`SELECT c.*, y.no, y.deposit_id, d.investor_id, i.name FROM closures c JOIN cycles y ON y.id = c.cycle_id JOIN deposits d ON d.id = y.deposit_id JOIN investors i ON i.id = d.investor_id
    WHERE NOT EXISTS (SELECT 1 FROM closure_reversals r WHERE r.closure_id = c.id) ORDER BY c.created_at`)
    .map((c) => ({ ...c, businessDate: businessDateOf(ctx, c.created_at) })) // the Cairo day of the closure, not the UTC day
    .filter((c) => compareDates(c.businessDate, from) >= 0 && compareDates(c.businessDate, to) <= 0);
  return { from, to, sums, closures: closures.map((c) => ({ id: c.id, investorName: c.name, cycleNo: Number(c.no), workValue: c.work_value, settlement: c.settlement, createdAt: c.created_at, businessDate: c.businessDate })) };
}

export function receipt(ctx, receiptNo) {
  const e = ctx.q.get(`SELECT l.*, i.name AS investor_name, i.phone, u.display_name AS by_name FROM ledger l LEFT JOIN investors i ON i.id = l.investor_id LEFT JOIN users u ON u.id = l.created_by WHERE l.receipt_no = ?`, BigInt(receiptNo)) ?? fail('NOT_FOUND', 404);
  const batch = ctx.q.all('SELECT l.*, y.no AS cycle_no FROM ledger l LEFT JOIN cycles y ON y.id = l.cycle_id WHERE l.batch_id = ? ORDER BY l.receipt_no', e.batch_id);
  const reversedBy = ctx.q.get('SELECT receipt_no FROM ledger WHERE reversal_of = ?', e.id);
  return { entry: e, batch, reversedBy: reversedBy?.receipt_no ?? null };
}

export function investorLedger(ctx, investorId) {
  getInvestorRow(ctx, investorId);
  const rows = ctx.q.all('SELECT l.*, y.no AS cycle_no, o.kind AS orig_kind, u.display_name AS by_name FROM ledger l LEFT JOIN cycles y ON y.id = l.cycle_id LEFT JOIN ledger o ON o.id = l.reversal_of LEFT JOIN users u ON u.id = l.created_by WHERE l.investor_id = ? ORDER BY l.business_date, l.receipt_no', investorId);
  const reversed = new Set(rows.filter((r) => r.reversal_of).map((r) => r.reversal_of));
  return rows.map((r) => ({ ...r, reversed: reversed.has(r.id) }));
}

// ---------------------------------------------------------------- Excel import (D-15)
/**
 * Import investors and deposits from sheet rows. Everything is re-validated here (the phone's preview is only a
 * convenience) and executed in the caller's single transaction: either every row is imported or none.
 * `expectedDigest` is the plan the admin confirmed; if the data changed meanwhile (e.g. the other admin added an
 * investor with the same phone), the import is refused and must be previewed again.
 * The import never changes the cash register: imported capital was received (and put to work) before the system,
 * and imported paid installments were paid before it, so one balancing entry cancels their net effect.
 */
export function importRows(ctx, { rows, fileName, expectedDigest, requireDigest }) {
  if (!Array.isArray(rows) || rows.length === 0) fail('IMPORT_EMPTY');
  if (rows.length > MAX_IMPORT_ROWS) fail('IMPORT_TOO_MANY', 400, { max: MAX_IMPORT_ROWS });
  const errors = [], values = [];
  rows.forEach((raw, i) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) { errors.push({ rowNo: i + 2, field: null, code: 'INVALID_ROW' }); return; }
    const clean = Object.fromEntries(['name', 'phone', 'investorNotes', 'amount', 'rate', 'startDate', 'payout', 'tasfya', 'paid', 'depositNote']
      .map((k) => [k, raw[k] == null ? '' : String(raw[k]).slice(0, 2000)]));
    clean.rowNo = Number.isSafeInteger(raw.rowNo) && raw.rowNo > 0 && raw.rowNo < 1e6 ? raw.rowNo : i + 2;
    const r = normalizeImportRow(clean, ctx.today);
    for (const e of r.errors) errors.push({ rowNo: clean.rowNo, ...e });
    if (r.value) values.push(r.value);
  });
  const grouped = groupImportRows(values);
  errors.push(...grouped.errors);
  if (errors.length) fail('IMPORT_INVALID', 400, { errors: errors.slice(0, 300), count: errors.length });

  // match existing active investors: by phone, otherwise by exact name when it is unambiguous
  const active = ctx.q.all('SELECT id, name, phone FROM investors WHERE archived_at IS NULL');
  const norm = (s) => String(s).trim().replace(/\s+/g, ' ');
  for (const g of grouped.groups) {
    const m = g.phone ? active.filter((a) => a.phone === g.phone) : active.filter((a) => norm(a.name) === norm(g.name) && !a.phone);
    g.match = m.length === 1 ? { id: m[0].id, name: m[0].name } : null;
    if (g.phone && g.match && norm(g.match.name) !== norm(g.name)) g.nameDiffers = true; // shown in the preview
    if (!g.match) g.sameNameExists = active.some((a) => norm(a.name) === norm(g.name)); // a new investor with a name already in use
  }
  const plan = grouped.groups.map((g) => ({ key: g.key, match: g.match?.id ?? null, name: g.name,
    deposits: g.rows.map((v) => [v.principal, v.ratePpm, v.startDate, v.payout, v.tasfyaMonths, v.paid, v.depositNote]) }));
  const digest = sha256(canonical({ today: ctx.today, plan })).slice(0, 32);
  if (requireDigest && expectedDigest !== digest) fail('IMPORT_PLAN_CHANGED', 409, { digest });

  const sum = { investorsNew: 0, investorsExisting: 0, deposits: 0, capital: 0n, monthlyProfit: 0n, paidCount: 0, paidAmount: 0n, overdueCount: 0, overdueAmount: 0n };
  const preview = [];
  for (const g of grouped.groups) {
    let investorId = g.match?.id;
    const at = (rowNo, fn) => { try { return fn(); } catch (e) { if (e instanceof AppError) fail('IMPORT_ROW_FAILED', 409, { rowNo, code: e.code }); throw e; } };
    if (investorId) sum.investorsExisting++;
    else { investorId = at(g.rows[0].rowNo, () => createInvestor(ctx, { name: g.name, phone: g.phone, notes: g.investorNotes })).id; sum.investorsNew++; }
    for (const v of g.rows) {
      const dep = at(v.rowNo, () => createDeposit(ctx, { investorId, principal: v.principal, ratePpm: v.ratePpm, startDate: v.startDate, payout: v.payout, tasfyaMonths: v.tasfyaMonths, note: v.depositNote ?? 'مستورد من Excel' }));
      for (const inst of v.paidInstallments) {
        at(v.rowNo, () => recordPayments(ctx, { items: [{ kind: 'PROFIT', depositId: dep.deposit.id, cycleNo: 1, installmentNo: inst.no, amount: inst.amount }], businessDate: inst.dueDate, note: 'مستورد: دُفع قبل النظام' }));
        sum.paidCount++; sum.paidAmount += inst.amount;
      }
      sum.deposits++; sum.capital += v.principal; sum.monthlyProfit += cycleOrdinary({ principal: v.principal, ratePpm: v.ratePpm, months: 1 }).monthly;
      for (const inst of v.overdueInstallments) { sum.overdueCount++; sum.overdueAmount += inst.amount; }
      preview.push({ rowNo: v.rowNo, name: g.name, existing: g.match?.name ?? null, nameDiffers: !!g.nameDiffers, sameNameExists: !!g.sameNameExists, principal: v.principal, ratePpm: v.ratePpm, startDate: v.startDate, payout: v.payout, tasfyaMonths: v.tasfyaMonths, paid: v.paid, overdue: v.overdueInstallments.length });
    }
  }
  const net = sum.capital - sum.paidAmount;
  if (net !== 0n) recordCash(ctx, { kind: net > 0n ? 'CASH_OUT' : 'CASH_IN', amount: net > 0n ? net : -net, businessDate: ctx.today, note: 'موازنة الاستيراد: رأس المال المستورد مُشغّل من قبل والأرباح المستوردة دُفعت قبل النظام' });
  audit(ctx, { action: 'IMPORT', entityType: 'import', entityId: digest, reason: String(fileName ?? '').slice(0, 120) || null,
    after: { digest, investorsNew: sum.investorsNew, investorsExisting: sum.investorsExisting, deposits: sum.deposits, capital: sum.capital, paidCount: sum.paidCount } });
  return { digest, summary: sum, rows: preview };
}