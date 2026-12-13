// Pure accounting rules. Deterministic: same inputs -> same outputs. No I/O, no clock, no floats.
// See docs/ACCOUNTING_RULES.md for the rules and the provisional decisions (D-xx) they implement.
import { monthlyProfit, MAX_AMOUNT } from './money.js';
import { addMonths, compareDates, wholeMonthsBetween, addDays } from './dates.js';

export const PAYOUT = Object.freeze({ MONTHLY: 'monthly', ANNUAL: 'annual' });
export const TASFYA_MONTHS = Object.freeze([6, 12]);
export const CHANGE = Object.freeze({ RATE: 'RATE', WITHDRAW_PARTIAL: 'WITHDRAW_PARTIAL', WITHDRAW_FULL: 'WITHDRAW_FULL' });

export class RuleError extends Error {
  constructor(code, details) { super(code); this.code = code; this.details = details; }
}

/** Validate the terms of a new deposit. */
export function validateDepositTerms({ principal, ratePpm, startDate, payout, tasfyaMonths }) {
  if (typeof principal !== 'bigint' || principal <= 0n || principal > MAX_AMOUNT) throw new RuleError('INVALID_PRINCIPAL');
  if (typeof ratePpm !== 'bigint' || ratePpm <= 0n || ratePpm > 1_000_000n) throw new RuleError('INVALID_RATE');
  if (!Object.values(PAYOUT).includes(payout)) throw new RuleError('INVALID_PAYOUT');
  if (!TASFYA_MONTHS.includes(tasfyaMonths)) throw new RuleError('INVALID_TASFYA_PERIOD');
  addMonths(startDate, 0); // throws on invalid date
}

/**
 * Build cycle `no` of a deposit. Terms are constant inside a cycle (D-03, D-04): rate changes and
 * withdrawals take effect only at a cycle boundary. Returns null when a full withdrawal ends the deposit.
 * @param deposit {startDate, tasfyaMonths, principal, ratePpm}
 * @param prev previous cycle or null
 * @param changes term changes whose effectiveCycleNo === no (not cancelled)
 */
export function buildCycle(deposit, prev, changes = []) {
  const no = prev ? prev.no + 1 : 1;
  let principal = prev ? prev.principal : deposit.principal;
  let ratePpm = prev ? prev.ratePpm : deposit.ratePpm;
  for (const c of changes) if (c.effectiveCycleNo !== no) throw new RuleError('CHANGE_WRONG_CYCLE');
  if (no === 1 && changes.length) throw new RuleError('CHANGE_ON_FIRST_CYCLE');
  if (changes.some((c) => c.type === CHANGE.WITHDRAW_FULL)) return null;
  for (const c of changes.filter((c) => c.type === CHANGE.WITHDRAW_PARTIAL)) {
    if (c.amount <= 0n || c.amount >= principal) throw new RuleError('WITHDRAW_AMOUNT_INVALID');
    principal -= c.amount;
  }
  const rates = changes.filter((c) => c.type === CHANGE.RATE);
  if (rates.length > 1) throw new RuleError('MULTIPLE_RATE_CHANGES');
  if (rates.length) ratePpm = rates[0].ratePpm;
  const T = deposit.tasfyaMonths;
  const offset = (no - 1) * T;
  return {
    no, principal, ratePpm, months: T, startOffset: offset,
    startDate: addMonths(deposit.startDate, offset),
    endDate: addMonths(deposit.startDate, offset + T),
  };
}

/** Ordinary (agreed) profit of a cycle. Not compounded: based on the cycle principal only. */
export function cycleOrdinary(cycle) {
  const monthly = monthlyProfit(cycle.principal, cycle.ratePpm);
  return { monthly, total: monthly * BigInt(cycle.months) };
}

/**
 * Ordinary payout installments of a cycle (D-07). Monthly: one per month, due at the month's end
 * (anchored on the deposit date). Annual: chunks of up to 12 months inside the cycle, due at the chunk's end,
 * so with a 6-month Tasfya the annual installment falls at the cycle end.
 */
export function cycleInstallments(cycle, deposit) {
  const { monthly } = cycleOrdinary(cycle);
  const chunk = deposit.payout === PAYOUT.MONTHLY ? 1 : 12;
  const out = [];
  for (let k = 0, n = 1; k < cycle.months; k += chunk, n++) {
    const m = Math.min(chunk, cycle.months - k);
    out.push({ no: n, months: m, amount: monthly * BigInt(m), fromDate: addMonths(deposit.startDate, cycle.startOffset + k), dueDate: addMonths(deposit.startDate, cycle.startOffset + k + m) });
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

/** Ordinary profit accrued so far in a cycle (whole months elapsed, D-01). */
export function accruedToDate(cycle, deposit, today) {
  const elapsed = Math.min(cycle.months, Math.max(0, wholeMonthsBetween(deposit.startDate, today) - cycle.startOffset));
  return cycleOrdinary(cycle).monthly * BigInt(elapsed);
}

/**
 * Tasfya (settlement) of a cycle.
 *   recalculated = round(workValue x rate) x months           (D-08: rounded per month, like the ordinary profit)
 *   theoretical  = recalculated - ordinary accrued
 *   settlement   = recalculated - profit actually paid for the cycle
 * settlement > 0: company pays the investor; < 0: investor returns; 0: nothing to settle.
 * Unpaid ordinary installments are absorbed into the settlement (no double counting).
 */
export function computeTasfya(cycle, workValue, profitPaid) {
  if (typeof workValue !== 'bigint' || workValue < 0n || workValue > MAX_AMOUNT) throw new RuleError('INVALID_WORK_VALUE');
  if (typeof profitPaid !== 'bigint' || profitPaid < 0n) throw new RuleError('INVALID_PAID');
  const ordinary = cycleOrdinary(cycle);
  const monthlyRecalculated = monthlyProfit(workValue, cycle.ratePpm);
  const recalculated = monthlyRecalculated * BigInt(cycle.months);
  const theoretical = recalculated - ordinary.total;
  const settlement = recalculated - profitPaid;
  return {
    months: cycle.months, principal: cycle.principal, ratePpm: cycle.ratePpm, workValue,
    ordinaryMonthly: ordinary.monthly, ordinaryTotal: ordinary.total,
    monthlyRecalculated, recalculated, theoretical, profitPaid,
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

/** Cash effect of a ledger entry kind (+ money in, - money out). */
export const CASH_SIGN = Object.freeze({
  CAPITAL_IN: 1n, CAPITAL_OUT: -1n, PROFIT: -1n, SETTLEMENT_PAYOUT: -1n, SETTLEMENT_REFUND: 1n, CASH_IN: 1n, CASH_OUT: -1n,
});

/** Horizons used by the liquidity forecast, in days. */
export const HORIZONS = Object.freeze([
  { key: 'd7', days: 7 }, { key: 'd30', days: 30 }, { key: 'd60', days: 60 }, { key: 'd90', days: 90 },
  { key: 'm6', months: 6 }, { key: 'm12', months: 12 },
]);

/**
 * Liquidity forecast. items: [{category, dueDate, amount, direction:'out'|'in'}].
 * Categories: OVERDUE (out, already due), PROFIT_DUE (out), SETTLEMENT_PAYABLE (out),
 * CAPITAL_WITHDRAWAL (out), REFUND_RECEIVABLE (in, never counted as available cash),
 * TASFYA_PENDING (amount unknown: counted, never valued).
 */
export function liquidityForecast(items, cashBalance, today) {
  const result = {};
  for (const h of HORIZONS) {
    const end = h.days ? addDays(today, h.days) : addMonths(today, h.months);
    const sums = { overdue: 0n, certainOut: 0n, withdrawals: 0n, settlementsPayable: 0n, refundsReceivable: 0n, tasfyaPendingCount: 0 };
    for (const it of items) {
      const inWindow = compareDates(it.dueDate, end) <= 0;
      if (!inWindow) continue;
      const isOverdue = compareDates(it.dueDate, today) <= 0;
      switch (it.category) {
        case 'PROFIT_DUE': if (isOverdue) sums.overdue += it.amount; else sums.certainOut += it.amount; break;
        case 'SETTLEMENT_PAYABLE': sums.settlementsPayable += it.amount; break;
        case 'CAPITAL_WITHDRAWAL': sums.withdrawals += it.amount; break;
        case 'REFUND_RECEIVABLE': sums.refundsReceivable += it.amount; break;
        case 'TASFYA_PENDING': sums.tasfyaPendingCount += 1; break;
        default: throw new RuleError('UNKNOWN_CATEGORY');
      }
    }
    const totalOut = sums.overdue + sums.certainOut + sums.withdrawals + sums.settlementsPayable;
    const after = cashBalance - totalOut; // refunds receivable deliberately excluded (not cash yet)
    result[h.key] = { endDate: end, ...sums, totalOut, cashAfter: after, shortfall: after < 0n ? -after : 0n };
  }
  return { cashBalance, today, horizons: result };
}
