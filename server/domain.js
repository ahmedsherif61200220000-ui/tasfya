// Business operations (writing side). Each function runs inside one 'write' transaction opened by the HTTP layer:
// every operation is atomic and the two admins' writes are serialised, so checks made here cannot be outrun.
import { randomId, sha256 } from './crypto.js';
import { canonical, rowFingerprint } from './audit.js';
import { MAX_AMOUNT } from '../shared/money.js';
import { isValidDate, compareDates, addMonths } from '../shared/dates.js';
import { importTerms, MAX_IMPORT_ROWS } from '../shared/import.js';
import {
  cycleInstallments, cycleOrdinary, computeTasfya, settlementOutstanding, checkSettlementMovement, validateDepositTerms,
  checkWithdrawal, monthIndex, RuleError, WITHDRAW,
} from '../shared/accounting.js';
import { checkRecovery } from './auth.js';
import { fail, loadBook, loadExpenses, investorSnapshot, getInvestorRow, getSettings, paidMap, movesOf, sumOf, cyclesOf, depositStatus, businessDateOf } from './book.js';

// ---------------------------------------------------------------- input checks
/** Strict integer parsing for piasters: a bigint, a safe integer, or a string of digits (optional leading '-'). */
export function strictInt(v, code = 'INVALID_AMOUNT') {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v === 'string' && /^-?\d{1,20}$/.test(v)) return BigInt(v);
  return fail(code);
}
const requireAmount = (v) => { const a = strictInt(v); if (a <= 0n || a > MAX_AMOUNT) fail('INVALID_AMOUNT'); return a; };
const requireDate = (d) => { if (!isValidDate(d)) fail('INVALID_DATE'); return d; };
const pastDate = (ctx, d) => { requireDate(d); if (compareDates(d, ctx.today) > 0) fail('DATE_IN_FUTURE'); return d; };
const requireMonth = (m) => { if (typeof m !== 'string' || !isValidDate(m + '-01')) fail('INVALID_DATE'); return m; };
/**
 * Free text (names, phones, notes, reasons) arrives encrypted by the phone. Refusing anything else guarantees that a
 * faulty client can never leave readable personal data on the server.
 */
const SEALED = /^e1\.[A-Za-z0-9_-]{80,12000}$/;
export function sealed(v, code = 'NOT_ENCRYPTED') { if (typeof v !== 'string' || !SEALED.test(v)) fail(code); return v; }
const optSealed = (v, code) => (v == null || v === '' ? null : sealed(v, code));
const reasonOf = (v) => (v == null || v === '' ? fail('REASON_REQUIRED') : sealed(v));
const methodOf = (m) => { if (m == null || m === '') return null; if (typeof m !== 'string' || m.length > 40) fail('INVALID_METHOD'); return m; };
const ruled = (fn, status = 400) => { try { return fn(); } catch (e) { if (e instanceof RuleError) fail(e.code, status, e.details && Object.fromEntries(Object.entries(e.details).map(([k, v]) => [k, String(v)]))); throw e; } };

const who = (ctx) => ({ created_at: ctx.nowIso, created_by: ctx.user.id });
const fp = (ctx, table, row) => ({ _fp: rowFingerprint(ctx.keys.audit, table, row) });
async function ledger(ctx, e) {
  return ctx.w.insert('ledger', { id: randomId(), receipt_no: await ctx.w.nextReceiptNo(), ...who(ctx), session_id: ctx.session?.id, ...e }, { investorId: e.investor_id });
}
async function bookDeposit(ctx, id) {
  if (typeof id !== 'string') fail('NOT_FOUND', 404);
  const book = await loadBook(ctx, { depositId: id });
  return { book, d: book.byId.get(id) ?? fail('NOT_FOUND', 404) };
}
const live = (d) => { if (d.cancelled) fail('DEPOSIT_CANCELLED', 409); return d; };

// ---------------------------------------------------------------- investors
export function createInvestor(ctx, { name, phone, notes }) {
  const row = ctx.w.insert('investors', { id: randomId(), name: sealed(name, 'INVALID_NAME'), phone: optSealed(phone, 'INVALID_PHONE'), notes: optSealed(notes, 'INVALID_NOTES'), ...who(ctx), version: 1n }, { audited: false });
  ctx.w.audit({ action: 'INVESTOR_CREATE', entityType: 'investors', entityId: row.id, investorId: row.id, after: { name: row.name, phone: row.phone, notes: row.notes, ...fp(ctx, 'investors', row) } });
  return row;
}
export async function updateInvestor(ctx, id, { name, phone, notes, version }) {
  const before = await getInvestorRow(ctx, id);
  if (strictInt(version ?? -1, 'INVALID_VERSION') !== before.version) fail('STALE_VERSION', 409); // optimistic concurrency, never last-write-wins
  // a field that is not sent keeps its value (only an explicit null or '' clears it)
  const after = { ...before, version: before.version + 1n,
    name: name === undefined ? before.name : sealed(name, 'INVALID_NAME'),
    phone: phone === undefined ? before.phone : optSealed(phone, 'INVALID_PHONE'),
    notes: notes === undefined ? before.notes : optSealed(notes, 'INVALID_NOTES') };
  await ctx.q.run('UPDATE tasfya.investors SET name = $1, phone = $2, notes = $3, version = $4 WHERE id = $5', after.name, after.phone, after.notes, after.version, id);
  const pick = (r) => ({ name: r.name, phone: r.phone, notes: r.notes });
  ctx.w.audit({ action: 'INVESTOR_UPDATE', entityType: 'investors', entityId: id, investorId: id, before: pick(before), after: { ...pick(after), ...fp(ctx, 'investors', after) } });
  return after;
}
export async function setInvestorArchived(ctx, id, archived, reason) {
  reason = reasonOf(reason);
  const { investor: inv, deposits, totals } = await investorSnapshot(ctx, id);
  if (archived) {
    if (inv.archived_at) fail('ALREADY_ARCHIVED', 409);
    const real = deposits.filter((d) => d.status !== 'cancelled');
    if (real.some((d) => d.status !== 'ended')) fail('HAS_ACTIVE_DEPOSITS', 409);
    if (real.some((d) => d.cycles.some((c) => c.state === 'awaiting_tasfya'))) fail('HAS_PENDING_TASFYA', 409);
    if (totals.owedToInvestor > 0n || totals.owedByInvestor > 0n || real.some((d) => d.cycles.some((c) => c.installments.some((i) => i.remaining > 0n)))) fail('HAS_OPEN_BALANCES', 409);
  } else if (!inv.archived_at) fail('NOT_ARCHIVED', 409);
  const after = { ...inv, archived_at: archived ? ctx.nowIso : null, version: inv.version + 1n };
  await ctx.q.run('UPDATE tasfya.investors SET archived_at = $1, version = $2 WHERE id = $3', after.archived_at, after.version, id);
  ctx.w.audit({ action: archived ? 'INVESTOR_ARCHIVE' : 'INVESTOR_UNARCHIVE', entityType: 'investors', entityId: id, investorId: id, reason, after: fp(ctx, 'investors', after) });
}

// ---------------------------------------------------------------- deposits
export async function createDeposit(ctx, { investorId, principal, ratePpm, startDate, payout, tasfyaMonths, receivedDate, method, note }) {
  const inv = await getInvestorRow(ctx, String(investorId ?? ''));
  if (inv.archived_at) fail('INVESTOR_ARCHIVED', 409);
  const terms = { principal: requireAmount(principal), ratePpm, startDate: requireDate(startDate), payout, tasfyaMonths: Number(tasfyaMonths) };
  ruled(() => validateDepositTerms(terms));
  if (compareDates(terms.startDate, addMonths(ctx.today, 12)) > 0) fail('START_TOO_FAR');
  const received = pastDate(ctx, receivedDate ?? terms.startDate);
  return insertDeposit(ctx, inv.id, terms, { received, method: methodOf(method), note: optSealed(note, 'INVALID_NOTE') });
}
async function insertDeposit(ctx, investorId, t, { received, method = null, note }) {
  const row = ctx.w.insert('deposits', { id: randomId(), investor_id: investorId, principal: t.principal, rate_ppm: t.ratePpm, start_date: t.startDate, payout: t.payout, tasfya_months: BigInt(t.tasfyaMonths), note, ...who(ctx) }, { investorId });
  const entry = await ledger(ctx, { batch_id: randomId(), kind: 'CAPITAL_IN', investor_id: investorId, deposit_id: row.id, amount: t.principal, business_date: received, method, note });
  return { deposit: row, receiptNo: entry.receipt_no };
}

/** Cancel a deposit entered by mistake (e.g. 500,000 instead of 50,000). Kept in history; capital entry reversed. */
export async function cancelDeposit(ctx, depositId, reason) {
  const { d } = await bookDeposit(ctx, depositId);
  if (d.cancelled) fail('ALREADY_CANCELLED', 409);
  reason = reasonOf(reason);
  if ([...d.paid.values()].some((m) => sumOf(m) > 0n) || [...d.moves.values()].some((m) => m.payouts || m.refunds)) fail('DEPOSIT_HAS_PAYMENTS', 409);
  if (d.closures.size) fail('DEPOSIT_HAS_CLOSURES', 409);
  if (d.rateChanges.length || d.withdrawals.length) fail('DEPOSIT_HAS_CHANGES', 409);
  ctx.w.insert('deposit_cancellations', { deposit_id: depositId, reason, ...who(ctx) }, { investorId: d.investorId });
  await reverseRow(ctx, await ctx.q.get("SELECT * FROM tasfya.ledger WHERE deposit_id = $1 AND kind = 'CAPITAL_IN'", depositId), reason);
}

/** Rate change from the next cycle. */
export async function addRateChange(ctx, depositId, { ratePpm, reason }) {
  const { d } = await bookDeposit(ctx, depositId);
  live(d); reason = reasonOf(reason);
  if (depositStatus(ctx, d) === 'ended') fail('DEPOSIT_ENDED', 409);
  const last = cyclesOf(ctx, d).at(-1);
  if (d.rateChanges.some((c) => c.effectiveCycleNo === last.no + 1)) fail('MULTIPLE_RATE_CHANGES', 409);
  const change = ctx.w.insert('rate_changes', { id: randomId(), deposit_id: depositId, effective_cycle_no: BigInt(last.no + 1), rate_ppm: ratePpm, reason, ...who(ctx) }, { investorId: d.investorId });
  return { change, effectiveDate: last.endDate };
}
export async function cancelRateChange(ctx, changeId, reason) {
  const t = (await ctx.q.get('SELECT * FROM tasfya.rate_changes WHERE id = $1', changeId)) ?? fail('NOT_FOUND', 404);
  const { d } = await bookDeposit(ctx, t.deposit_id);
  if (!d.rateChanges.some((c) => c.id === changeId)) fail('ALREADY_CANCELLED', 409);
  reason = reasonOf(reason);
  if (cyclesOf(ctx, d).at(-1).no >= Number(t.effective_cycle_no)) fail('CHANGE_ALREADY_APPLIED', 409);
  ctx.w.insert('rate_change_cancellations', { rate_change_id: changeId, reason, ...who(ctx) }, { investorId: d.investorId });
}

/** The investor takes capital back: effective at once, and the money leaves the cash register in the same operation. */
export async function withdraw(ctx, depositId, { type, amount, businessDate, method, reason }) {
  const { book, d } = await bookDeposit(ctx, depositId);
  live(d); reason = reasonOf(reason);
  const date = pastDate(ctx, businessDate);
  const taken = ruled(() => checkWithdrawal(d, { withdrawals: d.withdrawals, rateChanges: d.rateChanges, paidByCycle: d.paid, closedCycles: new Set(d.closures.keys()), today: ctx.today, payoutDay: book.payoutDay },
    { type, date, amount: type === WITHDRAW.PARTIAL ? requireAmount(amount) : undefined }), 409);
  const w = ctx.w.insert('withdrawals', { id: randomId(), deposit_id: depositId, type, amount: taken, business_date: date, reason, ...who(ctx) }, { investorId: d.investorId });
  const entry = await ledger(ctx, { batch_id: randomId(), kind: 'CAPITAL_OUT', investor_id: d.investorId, deposit_id: depositId, withdrawal_id: w.id, amount: taken, business_date: date, method: methodOf(method) });
  return { withdrawal: w, entries: [entry] };
}
/** Undo a withdrawal recorded by mistake (only the latest one). Its cash movement is reversed with it. */
export async function cancelWithdrawal(ctx, withdrawalId, reason) {
  const w = (await ctx.q.get('SELECT * FROM tasfya.withdrawals WHERE id = $1', withdrawalId)) ?? fail('NOT_FOUND', 404);
  const { d } = await bookDeposit(ctx, w.deposit_id);
  if (!d.withdrawals.some((x) => x.id === withdrawalId)) fail('ALREADY_CANCELLED', 409);
  if (d.withdrawals.at(-1).id !== withdrawalId) fail('LATER_WITHDRAWAL_EXISTS', 409);
  reason = reasonOf(reason);
  if ((await getInvestorRow(ctx, d.investorId)).archived_at) fail('INVESTOR_ARCHIVED', 409);
  const index = monthIndex(d, w.business_date);
  if ([...d.closures.keys()].some((no) => index < no * d.tasfyaMonths)) fail('CYCLE_CLOSED', 409);
  ctx.w.insert('withdrawal_cancellations', { withdrawal_id: withdrawalId, reason, ...who(ctx) }, { investorId: d.investorId });
  await reverseRow(ctx, await ctx.q.get("SELECT * FROM tasfya.ledger WHERE withdrawal_id = $1 AND kind = 'CAPITAL_OUT'", withdrawalId), reason);
}

// ---------------------------------------------------------------- payments
/**
 * Record one or more money movements in a single atomic batch.
 * Every item is checked against what is still owed inside the transaction, so if both admins try to pay the same
 * thing, the second is refused (ALREADY_PAID / EXCEEDS_REMAINING) instead of duplicated.
 */
export async function recordPayments(ctx, { items, businessDate, method, note }) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 200 || items.some((i) => i === null || typeof i !== 'object')) fail('INVALID_ITEMS');
  const date = pastDate(ctx, businessDate);
  const base = { batch_id: randomId(), business_date: date, method: methodOf(method), note: optSealed(note, 'INVALID_NOTE') };
  const ids = new Set(items.filter((i) => i.kind !== 'EXPENSE').map((i) => i.depositId));
  const book = ids.size ? await loadBook(ctx, ids.size === 1 ? { depositId: String([...ids][0]) } : {}) : null;
  const expenses = items.some((i) => i.kind === 'EXPENSE') ? new Map((await loadExpenses(ctx)).map((e) => [e.id, e])) : null;
  const entries = [];
  for (const it of items) {
    const amount = requireAmount(it.amount);
    if (it.kind === 'EXPENSE') {
      const e = expenses.get(it.expenseId) ?? fail('NOT_FOUND', 404);
      const period = requireMonth(it.period);
      if (period < e.startMonth || (e.endMonth && period > e.endMonth) || period > addMonths(ctx.today, 1).slice(0, 7)) fail('EXPENSE_MONTH_INVALID');
      if (e.paid.has(period)) fail('ALREADY_PAID', 409);
      if (amount !== e.amount) fail('FIGURES_CHANGED', 409, { amount: e.amount.toString() }); // the other admin changed the amount meanwhile
      e.paid.set(period, amount);
      entries.push(await ledger(ctx, { ...base, kind: 'EXPENSE', expense_id: e.id, period, amount }));
      continue;
    }
    const d = live(book.byId.get(it.depositId) ?? fail('NOT_FOUND', 404));
    if (compareDates(date, d.startDate) < 0) fail('DATE_BEFORE_DEPOSIT');
    const c = cyclesOf(ctx, d).find((x) => x.no === Number(it.cycleNo)) ?? fail('NOT_FOUND', 404);
    const row = { ...base, investor_id: d.investorId, deposit_id: d.id, cycle_no: BigInt(c.no), amount };
    if (it.kind === 'PROFIT') {
      if (d.closures.has(c.no)) fail('CYCLE_CLOSED', 409);
      if (compareDates(date, c.startDate) < 0) fail('DATE_BEFORE_CYCLE');
      const inst = cycleInstallments(c, d, book.payoutDay).find((x) => x.no === Number(it.installmentNo)) ?? fail('NOT_FOUND', 404);
      const paid = paidMap(d, c.no), before = paid.get(inst.no) ?? 0n;
      if (before >= inst.amount) fail('ALREADY_PAID', 409);
      if (amount > inst.amount - before) fail('EXCEEDS_REMAINING', 409, { remaining: (inst.amount - before).toString() });
      paid.set(inst.no, before + amount);
      entries.push(await ledger(ctx, { ...row, kind: 'PROFIT', installment_no: BigInt(inst.no), period: inst.period }));
    } else if (it.kind === 'SETTLEMENT_PAYOUT' || it.kind === 'SETTLEMENT_REFUND') {
      const cl = d.closures.get(c.no) ?? fail('CYCLE_NOT_CLOSED', 409);
      if (compareDates(date, businessDateOf(ctx, cl.createdAt)) < 0) fail('DATE_BEFORE_TASFYA');
      const m = movesOf(d, c.no);
      ruled(() => checkSettlementMovement(settlementOutstanding(cl.settlement, m.payouts, m.refunds), it.kind, amount), 409);
      m[it.kind === 'SETTLEMENT_PAYOUT' ? 'payouts' : 'refunds'] += amount;
      entries.push(await ledger(ctx, { ...row, kind: it.kind }));
    } else fail('INVALID_KIND');
  }
  return { batchId: base.batch_id, entries };
}

export async function recordCash(ctx, { kind, amount, businessDate, note }) {
  if (kind !== 'CASH_IN' && kind !== 'CASH_OUT') fail('INVALID_KIND');
  return ledger(ctx, { batch_id: randomId(), kind, amount: requireAmount(amount), business_date: pastDate(ctx, businessDate), note: note == null || note === '' ? fail('NOTE_REQUIRED') : sealed(note) });
}

const reverseRow = (ctx, e, reason) => ledger(ctx, {
  batch_id: randomId(), kind: 'REVERSAL', reversal_of: e.id, investor_id: e.investor_id, deposit_id: e.deposit_id, cycle_no: e.cycle_no, installment_no: e.installment_no,
  period: e.period, withdrawal_id: e.withdrawal_id, expense_id: e.expense_id, amount: e.amount, business_date: ctx.today, note: reason,
});
/** Traceable correction: a REVERSAL row cancels the original's effect; both stay in history. */
export async function reverseEntry(ctx, entryId, reason) {
  reason = reasonOf(reason);
  const e = (await ctx.q.get('SELECT * FROM tasfya.ledger WHERE id = $1', entryId)) ?? fail('NOT_FOUND', 404);
  if (e.kind === 'REVERSAL') fail('CANNOT_REVERSE_REVERSAL', 409);
  if (e.kind === 'CAPITAL_IN') fail('USE_DEPOSIT_CANCEL', 409);
  if (e.kind === 'CAPITAL_OUT') fail('USE_WITHDRAWAL_CANCEL', 409);
  if (await ctx.q.get('SELECT 1 AS x FROM tasfya.ledger WHERE reversal_of = $1', entryId)) fail('ALREADY_REVERSED', 409);
  return reverseRow(ctx, e, reason);
}

// ---------------------------------------------------------------- Tasfya
export async function previewTasfya(ctx, depositId, cycleNo, workValue) {
  const { d } = await bookDeposit(ctx, depositId);
  const cycle = cyclesOf(ctx, live(d)).find((c) => c.no === Number(cycleNo)) ?? fail('NOT_FOUND', 404);
  return { d, cycle, figures: ruled(() => computeTasfya(cycle, strictInt(workValue, 'INVALID_WORK_VALUE'), sumOf(paidMap(d, cycle.no)))) };
}
/**
 * Close a cycle. `expectedSettlement` is what the admin saw on the confirmation screen; if anything changed
 * meanwhile (e.g. the other admin recorded a payment), the close is refused and must be re-confirmed.
 */
export async function closeTasfya(ctx, depositId, cycleNo, { workValue, expectedSettlement }) {
  const { d, cycle, figures } = await previewTasfya(ctx, depositId, cycleNo, workValue);
  if (compareDates(cycle.endDate, ctx.today) > 0) fail('CYCLE_NOT_ENDED', 409);
  if (d.closures.has(cycle.no)) fail('ALREADY_CLOSED', 409);
  if (cycle.no > 1 && !d.closures.has(cycle.no - 1)) fail('PREVIOUS_CYCLE_OPEN', 409);
  if (expectedSettlement === undefined || strictInt(expectedSettlement) !== figures.settlement) fail('FIGURES_CHANGED', 409, { settlement: figures.settlement.toString() });
  const closure = ctx.w.insert('closures', { id: randomId(), deposit_id: d.id, cycle_no: BigInt(cycle.no), work_value: figures.workValue, settlement: figures.settlement, figures_json: JSON.stringify(figures, (_, v) => (typeof v === 'bigint' ? v.toString() : v)), ...who(ctx) }, { investorId: d.investorId });
  return { closure, figures };
}
/** Explicit, traced correction of a closed Tasfya. Only the latest closed cycle of a deposit can be reopened. */
export async function reverseTasfya(ctx, closureId, reason) {
  reason = reasonOf(reason);
  const cl = (await ctx.q.get('SELECT * FROM tasfya.closures WHERE id = $1', closureId)) ?? fail('NOT_FOUND', 404);
  const { d } = await bookDeposit(ctx, cl.deposit_id);
  const no = Number(cl.cycle_no);
  if (d.closures.get(no)?.id !== closureId) fail('ALREADY_REVERSED', 409);
  if ([...d.closures.keys()].some((k) => k > no)) fail('LATER_CYCLE_CLOSED', 409);
  // Settlement money already paid or received belongs to this closure. Reopening it while those movements stand
  // would let the same money be owed again (red-team RT-06): they must be reversed first, with their own reason.
  const m = movesOf(d, no);
  if (m.payouts !== 0n || m.refunds !== 0n) fail('SETTLEMENT_MOVEMENTS_EXIST', 409);
  ctx.w.insert('closure_reversals', { closure_id: closureId, reason, ...who(ctx) }, { investorId: d.investorId });
}

// ---------------------------------------------------------------- fixed monthly expenses
const pickExpense = (r) => ({ name: r.name, notes: r.notes, amount: r.amount, start_month: r.start_month, end_month: r.end_month });
export function createExpense(ctx, { name, notes, amount, startMonth }) {
  const start = requireMonth(startMonth ?? ctx.today.slice(0, 7));
  if (start > addMonths(ctx.today, 12).slice(0, 7) || start < addMonths(ctx.today, -12).slice(0, 7)) fail('EXPENSE_MONTH_INVALID');
  const row = ctx.w.insert('fixed_expenses', { id: randomId(), name: sealed(name, 'INVALID_NAME'), notes: optSealed(notes, 'INVALID_NOTES'), amount: requireAmount(amount), start_month: start, ...who(ctx), version: 1n }, { audited: false });
  ctx.w.audit({ action: 'EXPENSE_CREATE', entityType: 'fixed_expenses', entityId: row.id, after: { ...pickExpense(row), ...fp(ctx, 'fixed_expenses', row) } });
  return row;
}
/** A new amount applies to every month that is not paid yet; paid months keep what was paid. */
export async function updateExpense(ctx, id, { name, notes, amount, endMonth, version }) {
  const before = (await ctx.q.get('SELECT * FROM tasfya.fixed_expenses WHERE id = $1', id)) ?? fail('NOT_FOUND', 404);
  if (strictInt(version ?? -1, 'INVALID_VERSION') !== before.version) fail('STALE_VERSION', 409);
  const after = { ...before, version: before.version + 1n,
    name: name === undefined ? before.name : sealed(name, 'INVALID_NAME'),
    notes: notes === undefined ? before.notes : optSealed(notes, 'INVALID_NOTES'),
    amount: amount === undefined ? before.amount : requireAmount(amount),
    end_month: endMonth === undefined ? before.end_month : endMonth === null ? null : requireMonth(endMonth) };
  if (after.end_month) {
    // "the month before the first one" is allowed (nothing was ever due), but paid months cannot be cut off
    if (after.end_month < addMonths(after.start_month + '-01', -1).slice(0, 7)) fail('EXPENSE_MONTH_INVALID');
    const [e] = await loadExpenses(ctx, id);
    if ([...e.paid.keys()].some((p) => p > after.end_month)) fail('EXPENSE_PAID_AFTER_END', 409);
  }
  await ctx.q.run('UPDATE tasfya.fixed_expenses SET name = $1, notes = $2, amount = $3, end_month = $4, version = $5 WHERE id = $6', after.name, after.notes, after.amount, after.end_month, after.version, id);
  ctx.w.audit({ action: 'EXPENSE_UPDATE', entityType: 'fixed_expenses', entityId: id, before: pickExpense(before), after: { ...pickExpense(after), ...fp(ctx, 'fixed_expenses', after) } });
  return after;
}

// ---------------------------------------------------------------- settings
const SETTINGS = {
  currency: (v) => /^.{1,8}$/u.test(v), digits: (v) => /^(latn|arab)$/.test(v), companyName: (v) => v === '' || SEALED.test(v), payoutDay: (v) => /^([1-9]|1\d|2[0-8])$/.test(v),
};
export async function setSetting(ctx, key, value) {
  const before = (await getSettings(ctx))[key] ?? null;
  if (before === value) return;
  await ctx.q.run('INSERT INTO tasfya.settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value);
  ctx.w.audit({ action: 'SETTING_CHANGE', entityType: 'settings', entityId: key, before, after: { value, ...fp(ctx, 'settings', { key, value }) } });
}
export async function changeSettings(ctx, body) {
  const entries = Object.entries(body);
  for (const [k, v] of entries) if (!Object.hasOwn(SETTINGS, k) || typeof v !== 'string' || !SETTINGS[k](v)) fail('INVALID_SETTING');
  for (const [k, v] of entries) await setSetting(ctx, k, v);
}
/** The first phone stores a known text encrypted with the names key: later phones use it to check the typed code. */
export async function setNamesCheck(ctx, check) {
  if ((await getSettings(ctx)).namesCheck) fail('NAMES_KEY_EXISTS', 409);
  await setSetting(ctx, 'namesCheck', sealed(check));
}

/**
 * The names code was lost: with the paper RECOVERY code an admin replaces the check by one made with a new names code.
 * Names written with the old code can no longer be read (amounts are not affected); they can be typed again.
 * Every other phone is logged out, so that no phone goes on writing with the old code: each one asks for the new code.
 * Returns {error} instead of throwing when the recovery code is wrong, so that the failed attempt is still recorded.
 */
export async function resetNamesCheck(ctx, { recoveryCode, check }) {
  const bad = await checkRecovery(ctx, recoveryCode);
  if (bad) return bad;
  const value = sealed(check);
  const investors = Number((await ctx.q.get('SELECT COUNT(*)::bigint AS n FROM tasfya.investors')).n);
  await setSetting(ctx, 'namesCheck', value);
  const out = await ctx.q.run('UPDATE tasfya.sessions SET revoked_at = $1, revoked_by = $2 WHERE id <> $3 AND revoked_at IS NULL', ctx.nowIso, 'names-reset', ctx.session.id);
  ctx.w.audit({ action: 'NAMES_KEY_RESET', entityType: 'settings', entityId: 'namesCheck', reason: `investors=${investors} sessions_logged_out=${out.changes}` });
  return { ok: true, investors };
}

// ---------------------------------------------------------------- Excel import (D-15)
/**
 * Import investors and deposits. The phone groups the rows by name and matches existing investors (only it can read
 * names); every amount, rate, date and count is re-validated here from the raw cell text. Runs in the caller's single
 * transaction: either every row is imported or none. `expectedDigest` is the plan the admin confirmed; if the data
 * changed meanwhile (e.g. the other admin added or renamed an investor), the import must be previewed again.
 * The import never changes the cash register: imported capital was received (and put to work) before the system, and
 * imported paid months were paid before it, so one balancing entry cancels their net effect.
 */
export async function importRows(ctx, { groups, expectedDigest, requireDigest }) {
  if (!Array.isArray(groups) || groups.length === 0) fail('IMPORT_EMPTY');
  if (groups.some((g) => g === null || typeof g !== 'object' || !Array.isArray(g.rows) || g.rows.length === 0 || g.rows.some((r) => r === null || typeof r !== 'object'))) fail('IMPORT_INVALID', 400, { errors: [], count: 1 });
  if (groups.reduce((s, g) => s + g.rows.length, 0) > MAX_IMPORT_ROWS) fail('IMPORT_TOO_MANY', 400, { max: MAX_IMPORT_ROWS });
  const payoutDay = Number((await getSettings(ctx)).payoutDay ?? 1);
  const active = new Map((await ctx.q.all('SELECT id, version FROM tasfya.investors WHERE archived_at IS NULL ORDER BY id')).map((r) => [r.id, r.version]));
  const errors = [], used = new Set();
  let n = 1;
  const plan = groups.map((g) => {
    const investorId = g.investorId ?? null;
    if (investorId !== null && (!active.has(investorId) || used.has(investorId))) fail('IMPORT_PLAN_CHANGED', 409);
    if (investorId !== null) used.add(investorId);
    const person = investorId === null ? { name: sealed(g.name, 'INVALID_NAME'), phone: optSealed(g.phone, 'INVALID_PHONE'), notes: optSealed(g.notes, 'INVALID_NOTES') } : {};
    return { investorId, ...person, rows: g.rows.map((raw) => {
      n++;
      const rowNo = Number.isSafeInteger(raw.rowNo) && raw.rowNo > 0 && raw.rowNo < 1e6 ? raw.rowNo : n;
      const r = importTerms(Object.fromEntries(['amount', 'rate', 'startDate', 'payout', 'tasfya', 'paid'].map((k) => [k, raw[k] == null ? '' : String(raw[k]).slice(0, 200)])), { today: ctx.today, payoutDay });
      for (const e of r.errors) errors.push({ rowNo, ...e });
      return { rowNo, note: optSealed(raw.depositNote, 'INVALID_NOTE'), ...r.value };
    }) };
  });
  if (errors.length) fail('IMPORT_INVALID', 400, { errors: errors.slice(0, 300), count: errors.length });
  const digest = sha256(canonical({ today: ctx.today, payoutDay, active: [...active], plan: plan.map((g) => [g.investorId, g.rows.map((r) => [r.principal, r.ratePpm, r.startDate, r.payout, r.tasfyaMonths, r.paid])]) })).slice(0, 32);
  if (requireDigest && expectedDigest !== digest) fail('IMPORT_PLAN_CHANGED', 409);

  const sum = { investorsNew: 0, investorsExisting: 0, deposits: 0, capital: 0n, monthlyProfit: 0n, paidCount: 0, paidAmount: 0n, overdueCount: 0, overdueAmount: 0n };
  const preview = [];
  for (const g of plan) {
    if (g.investorId) sum.investorsExisting++; else sum.investorsNew++;
    const investorId = g.investorId ?? createInvestor(ctx, g).id;
    for (const r of g.rows) {
      const { deposit } = await insertDeposit(ctx, investorId, r, { received: r.startDate, note: r.note ?? 'sys:IMPORTED' });
      for (const i of r.paidInstallments) {
        await ledger(ctx, { batch_id: randomId(), kind: 'PROFIT', investor_id: investorId, deposit_id: deposit.id, cycle_no: 1n, installment_no: BigInt(i.no), period: i.period, amount: i.amount, business_date: i.dueDate, note: 'sys:PAID_BEFORE' });
        sum.paidCount++; sum.paidAmount += i.amount;
      }
      for (const i of r.overdueInstallments) { sum.overdueCount++; sum.overdueAmount += i.amount; }
      sum.deposits++; sum.capital += r.principal; sum.monthlyProfit += cycleOrdinary({ monthPrincipals: [r.principal], ratePpm: r.ratePpm }).monthly;
      preview.push({ rowNo: r.rowNo, principal: r.principal, ratePpm: r.ratePpm, startDate: r.startDate, payout: r.payout, tasfyaMonths: r.tasfyaMonths, paid: r.paid, overdue: r.overdueInstallments.length });
    }
  }
  const net = sum.capital - sum.paidAmount;
  if (net !== 0n) await ledger(ctx, { batch_id: randomId(), kind: net > 0n ? 'CASH_OUT' : 'CASH_IN', amount: net > 0n ? net : -net, business_date: ctx.today, note: 'sys:IMPORT_BALANCE' });
  ctx.w.audit({ action: 'IMPORT', entityType: 'import', entityId: digest, after: { digest, investorsNew: sum.investorsNew, investorsExisting: sum.investorsExisting, deposits: sum.deposits, capital: sum.capital, paidCount: sum.paidCount } });
  return { digest, summary: sum, rows: preview };
}
