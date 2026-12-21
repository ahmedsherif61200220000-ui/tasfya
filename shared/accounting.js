// Pure accounting rules. Deterministic: same inputs -> same outputs. No I/O, no clock, no floats.
// The rules are the decisions confirmed by the owner: docs/ACCOUNTING_RULES.md.
//
// Vocabulary: a deposit earns WHOLE CALENDAR MONTHS. Month index 0 is its first profit month. A cycle is a run of
// 6 or 12 profit months, settled by a Tasfya when its last month is over. Cycles are derived from the records
// (deposit, rate changes, withdrawals), never stored.
import { monthlyProfit, MAX_AMOUNT } from './money.js';
import { addMonths, compareDates, addDays, parseDate, fmt } from './dates.js';

export const PAYOUT = Object.freeze({ MONTHLY: 'monthly', ANNUAL: 'annual' });
export const TASFYA_MONTHS = Object.freeze([6, 12]);
export const WITHDRAW = Object.freeze({ PARTIAL: 'PARTIAL', FULL: 'FULL' });
export const DEFAULT_PAYOUT_DAY = 1;

export class RuleError extends Error {
  constructor(code, details) { super(code); this.code = code; this.details = details; }
}

// ---------------------------------------------------------------- months
export const monthStart = (date) => date.slice(0, 8) + '01';
const monthNo = (date) => { const { y, m } = parseDate(date); return y * 12 + m - 1; };

/** A deposit made during a month earns from the next month; one made on the 1st earns that whole month. */
export function firstProfitMonth(startDate) {
  return parseDate(startDate).d === 1 ? startDate : addMonths(monthStart(startDate), 1);
}
/** Index of the profit month that contains `date` (0 = first profit month; 0 also before it). */
export function monthIndex(deposit, date) {
  return Math.max(0, monthNo(date) - monthNo(firstProfitMonth(deposit.startDate)));
}
/** The common pay day inside the month of `date`. Limited to 1..28 so that it exists in every month. */
export function payDayIn(date, payoutDay = DEFAULT_PAYOUT_DAY) {
  if (!Number.isInteger(payoutDay) || payoutDay < 1 || payoutDay > 28) throw new RuleError('INVALID_PAYOUT_DAY');
  const { y, m } = parseDate(date);
  return fmt({ y, m, d: payoutDay });
}

/** Validate the terms of a new deposit. */
export function validateDepositTerms({ principal, ratePpm, startDate, payout, tasfyaMonths }) {
  if (typeof principal !== 'bigint' || principal <= 0n || principal > MAX_AMOUNT) throw new RuleError('INVALID_PRINCIPAL');
  if (typeof ratePpm !== 'bigint' || ratePpm <= 0n || ratePpm > 1_000_000n) throw new RuleError('INVALID_RATE');
  if (!Object.values(PAYOUT).includes(payout)) throw new RuleError('INVALID_PAYOUT');
  if (!TASFYA_MONTHS.includes(tasfyaMonths)) throw new RuleError('INVALID_TASFYA_PERIOD');
  parseDate(startDate); // throws on invalid date
}

// ---------------------------------------------------------------- cycles
/** Capital left after every withdrawal (0 after a full one). */
export function principalAfter(deposit, withdrawals = []) {
  if (withdrawals.some((w) => w.type === WITHDRAW.FULL)) return 0n;
  return withdrawals.reduce((p, w) => p - w.amount, deposit.principal);
}
/** Capital that earns in profit month `index`: a withdrawal already counts for the whole month it happens in. */
function principalInMonth(deposit, withdrawals, index) {
  return principalAfter(deposit, withdrawals.filter((w) => monthIndex(deposit, w.date) <= index));
}

/**
 * Cycles of a deposit whose first day is not after `until` (the first cycle is always returned).
 * rateChanges: [{effectiveCycleNo, ratePpm}], withdrawals: [{type, amount, date}] — active ones only.
 * A cycle cut by a full withdrawal has `cut: true` and only its months before the withdrawal month; it has no Tasfya.
 */
export function buildCycles(deposit, { rateChanges = [], withdrawals = [], until }) {
  const T = deposit.tasfyaMonths;
  const first = firstProfitMonth(deposit.startDate);
  const full = withdrawals.find((w) => w.type === WITHDRAW.FULL);
  const endIndex = full ? monthIndex(deposit, full.date) : Infinity;
  const cycles = [];
  for (let no = 1; no <= 1000; no++) {
    const startOffset = (no - 1) * T;
    const startDate = addMonths(first, startOffset);
    if (no > 1 && (compareDates(startDate, until) > 0 || endIndex <= startOffset)) break;
    let ratePpm = deposit.ratePpm, from = 0;
    for (const c of rateChanges) if (c.effectiveCycleNo <= no && c.effectiveCycleNo >= from) { ratePpm = c.ratePpm; from = c.effectiveCycleNo; }
    const active = Math.max(0, Math.min(T, endIndex - startOffset));
    const monthPrincipals = Array.from({ length: active }, (_, k) => principalInMonth(deposit, withdrawals, startOffset + k));
    const endDate = addMonths(first, startOffset + T); // exclusive: the first day after the cycle
    cycles.push({
      no, startOffset, startDate, endDate, lastDay: addDays(endDate, -1), months: T, ratePpm, monthPrincipals,
      principal: monthPrincipals.at(-1) ?? 0n, cut: active < T,
    });
  }
  return cycles;
}

/** Agreed profit of a cycle, month by month. Not compounded: based on the capital only. */
export function cycleOrdinary(cycle) {
  const perMonth = cycle.monthPrincipals.map((p) => monthlyProfit(p, cycle.ratePpm));
  return { perMonth, monthly: perMonth.at(-1) ?? 0n, total: perMonth.reduce((s, x) => s + x, 0n) };
}

/**
 * Payout installments of a cycle. A month's profit is paid after the month is over, on the common pay day of the
 * following month. Monthly payout: one installment per month. Annual: one per (up to) 12 months of the cycle.
 */
export function cycleInstallments(cycle, deposit, payoutDay = DEFAULT_PAYOUT_DAY) {
  const { perMonth } = cycleOrdinary(cycle);
  const chunk = deposit.payout === PAYOUT.MONTHLY ? 1 : 12;
  const out = [];
  for (let k = 0, n = 1; k < perMonth.length; k += chunk, n++) {
    const part = perMonth.slice(k, k + chunk);
    out.push({
      no: n, months: part.length, amount: part.reduce((s, x) => s + x, 0n),
      fromDate: addMonths(cycle.startDate, k), period: addMonths(cycle.startDate, k + part.length - 1).slice(0, 7),
      dueDate: payDayIn(addMonths(cycle.startDate, k + part.length), payoutDay),
    });
  }
  return out;
}

/** Status of each installment given net paid amounts per installment number. */
export function installmentStatus(installments, paidByNo, today) {
  return installments.map((i) => {
    const paid = paidByNo.get(i.no) ?? 0n;
    const remaining = i.amount - paid;
    let status;
    if (remaining <= 0n) status = 'paid';
    else if (compareDates(i.dueDate, today) <= 0) status = paid > 0n ? 'partial_overdue' : 'overdue';
    else status = paid > 0n ? 'partial' : 'upcoming';
    return { ...i, paid, remaining: remaining > 0n ? remaining : 0n, status };
  });
}

/** Profit of the months of a cycle that are completely over. */
export function accruedToDate(cycle, today) {
  const over = Math.max(0, monthNo(today) - monthNo(cycle.startDate));
  return cycleOrdinary(cycle).perMonth.slice(0, over).reduce((s, x) => s + x, 0n);
}

/**
 * Check a withdrawal before it is recorded. It takes effect at once: no profit for its month on the money taken,
 * and after a full withdrawal no Tasfya for the running cycle.
 * paidByCycle: Map(cycleNo -> Map(installmentNo -> paid)); closedCycles: Set of cycle numbers with an active Tasfya.
 * Returns the amount to hand over.
 */
export function checkWithdrawal(deposit, { withdrawals, rateChanges = [], paidByCycle = new Map(), closedCycles = new Set(), today, payoutDay }, { type, amount, date }) {
  const left = principalAfter(deposit, withdrawals);
  if (left <= 0n) throw new RuleError('DEPOSIT_ENDED');
  if (!Object.values(WITHDRAW).includes(type)) throw new RuleError('INVALID_CHANGE');
  if (compareDates(date, today) > 0) throw new RuleError('DATE_IN_FUTURE');
  if (compareDates(date, deposit.startDate) < 0) throw new RuleError('DATE_BEFORE_DEPOSIT');
  if (withdrawals.some((w) => compareDates(w.date, date) > 0)) throw new RuleError('WITHDRAWAL_BEFORE_LAST');
  if (type === WITHDRAW.PARTIAL && (typeof amount !== 'bigint' || amount <= 0n || amount >= left)) throw new RuleError('WITHDRAW_AMOUNT_INVALID');
  const taken = type === WITHDRAW.FULL ? left : amount;
  const index = monthIndex(deposit, date);
  const until = today;
  const before = buildCycles(deposit, { rateChanges, withdrawals, until });
  for (const c of before) if (closedCycles.has(c.no) && index < c.startOffset + c.months) throw new RuleError('CYCLE_CLOSED');
  // profit already paid for the withdrawal month or later would become an overpayment: it must be reversed first
  const after = new Map(buildCycles(deposit, { rateChanges, withdrawals: [...withdrawals, { type, amount: taken, date }], until }).map((c) => [c.no, c]));
  for (const c of before) {
    const inst = new Map((after.has(c.no) ? cycleInstallments(after.get(c.no), deposit, payoutDay) : []).map((i) => [i.no, i.amount]));
    for (const [no, paid] of paidByCycle.get(c.no) ?? []) if (paid > (inst.get(no) ?? 0n)) throw new RuleError('PROFIT_PAID_AFTER_WITHDRAWAL');
  }
  return taken;
}

// ---------------------------------------------------------------- Tasfya
/**
 * Tasfya (settlement) of a complete cycle.
 *   recalculated = round(workValue x rate) x months   (rounded per month, like the agreed profit)
 *   settlement   = recalculated - profit actually paid for the cycle
 * settlement > 0: company pays the investor; < 0: investor returns; 0: nothing to settle.
 * Unpaid installments are absorbed into the settlement (no double counting).
 */
export function computeTasfya(cycle, workValue, profitPaid) {
  if (cycle.cut) throw new RuleError('CYCLE_WITHOUT_TASFYA');
  if (typeof workValue !== 'bigint' || workValue < 0n || workValue > MAX_AMOUNT) throw new RuleError('INVALID_WORK_VALUE');
  if (typeof profitPaid !== 'bigint' || profitPaid < 0n) throw new RuleError('INVALID_PAID');
  const ordinary = cycleOrdinary(cycle);
  const monthlyRecalculated = monthlyProfit(workValue, cycle.ratePpm);
  const recalculated = monthlyRecalculated * BigInt(cycle.months);
  const settlement = recalculated - profitPaid;
  return {
    months: cycle.months, principal: cycle.principal, ratePpm: cycle.ratePpm, workValue,
    ordinaryMonthly: ordinary.monthly, ordinaryTotal: ordinary.total,
    monthlyRecalculated, recalculated, theoretical: recalculated - ordinary.total, profitPaid,
    unpaidOrdinary: ordinary.total > profitPaid ? ordinary.total - profitPaid : 0n,
    settlement,
    outcome: settlement > 0n ? 'PAY_INVESTOR' : settlement < 0n ? 'INVESTOR_RETURNS' : 'NONE',
  };
}

/** Outstanding settlement after payouts (company -> investor) and refunds (investor -> company). */
export function settlementOutstanding(settlement, payouts, refunds) {
  return settlement - payouts + refunds; // >0 company still owes, <0 investor still owes
}

/** Validate that a settlement movement neither overshoots nor goes the wrong direction. */
export function checkSettlementMovement(outstanding, kind, amount) {
  if (amount <= 0n) throw new RuleError('INVALID_AMOUNT');
  if (kind === 'SETTLEMENT_PAYOUT') {
    if (outstanding <= 0n) throw new RuleError('NOTHING_TO_PAY');
    if (amount > outstanding) throw new RuleError('EXCEEDS_OUTSTANDING', { outstanding });
  } else if (kind === 'SETTLEMENT_REFUND') {
    if (outstanding >= 0n) throw new RuleError('NOTHING_TO_RECEIVE');
    if (amount > -outstanding) throw new RuleError('EXCEEDS_OUTSTANDING', { outstanding: -outstanding });
  } else throw new RuleError('INVALID_KIND');
}

// ---------------------------------------------------------------- fixed monthly expenses
/**
 * Months of a fixed expense from its first month to the month of `until` (or its last month), each due on the pay day
 * of that same month. The current amount applies to every month that is not paid yet; a paid month keeps what was paid.
 */
export function expenseMonths(expense, paidByPeriod, { until, today, payoutDay = DEFAULT_PAYOUT_DAY }) {
  const out = [];
  const last = expense.endMonth && expense.endMonth < until.slice(0, 7) ? expense.endMonth : until.slice(0, 7);
  for (let d = expense.startMonth + '-01', i = 0; d.slice(0, 7) <= last && i < 1200; d = addMonths(d, 1), i++) {
    const period = d.slice(0, 7), dueDate = payDayIn(d, payoutDay), paid = paidByPeriod.get(period);
    out.push({ period, dueDate, amount: paid ?? expense.amount, status: paid !== undefined ? 'paid' : compareDates(dueDate, today) <= 0 ? 'overdue' : 'upcoming' });
  }
  return out;
}

// ---------------------------------------------------------------- cash and forecast
/** Cash effect of a ledger entry kind (+ money in, - money out). */
export const CASH_SIGN = Object.freeze({
  CAPITAL_IN: 1n, CAPITAL_OUT: -1n, PROFIT: -1n, SETTLEMENT_PAYOUT: -1n, SETTLEMENT_REFUND: 1n, EXPENSE: -1n, CASH_IN: 1n, CASH_OUT: -1n,
});

/** Horizons used by the liquidity forecast. */
export const HORIZONS = Object.freeze([
  { key: 'd7', days: 7 }, { key: 'd30', days: 30 }, { key: 'd60', days: 60 }, { key: 'd90', days: 90 },
  { key: 'm6', months: 6 }, { key: 'm12', months: 12 },
]);

/**
 * Liquidity forecast. items: [{category, dueDate, amount}].
 * Categories: PROFIT_DUE, EXPENSE_DUE, SETTLEMENT_PAYABLE (out), REFUND_RECEIVABLE (in, never counted as available
 * cash), TASFYA_PENDING (amount unknown: counted, never valued).
 */
export function liquidityForecast(items, cashBalance, today) {
  const result = {};
  for (const h of HORIZONS) {
    const end = h.days ? addDays(today, h.days) : addMonths(today, h.months);
    const sums = { overdue: 0n, certainOut: 0n, expenses: 0n, settlementsPayable: 0n, refundsReceivable: 0n, tasfyaPendingCount: 0 };
    for (const it of items) {
      if (compareDates(it.dueDate, end) > 0) continue;
      switch (it.category) {
        case 'PROFIT_DUE': if (compareDates(it.dueDate, today) <= 0) sums.overdue += it.amount; else sums.certainOut += it.amount; break;
        case 'EXPENSE_DUE': sums.expenses += it.amount; break;
        case 'SETTLEMENT_PAYABLE': sums.settlementsPayable += it.amount; break;
        case 'REFUND_RECEIVABLE': sums.refundsReceivable += it.amount; break;
        case 'TASFYA_PENDING': sums.tasfyaPendingCount += 1; break;
        default: throw new RuleError('UNKNOWN_CATEGORY');
      }
    }
    const totalOut = sums.overdue + sums.certainOut + sums.expenses + sums.settlementsPayable;
    const after = cashBalance - totalOut; // refunds receivable deliberately excluded (not cash yet)
    result[h.key] = { endDate: end, ...sums, totalOut, cashAfter: after, shortfall: after < 0n ? -after : 0n };
  }
  return { cashBalance, today, horizons: result };
}
