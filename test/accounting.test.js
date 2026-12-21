import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMoney, parseRate, formatMoney, formatRate, divRound, monthlyProfit } from '../shared/money.js';
import { addMonths, wholeMonthsBetween, isValidDate, diffDays } from '../shared/dates.js';
import {
  buildCycles, cycleOrdinary, cycleInstallments, computeTasfya, settlementOutstanding, firstProfitMonth, monthIndex, payDayIn,
  checkSettlementMovement, installmentStatus, accruedToDate, liquidityForecast, validateDepositTerms, checkWithdrawal, expenseMonths, RuleError,
} from '../shared/accounting.js';

const E = (n) => BigInt(n) * 100n; // EGP -> piasters
const cyc = (d, opts = {}) => buildCycles(d, { until: d.startDate, ...opts });
const first = (d, opts) => cyc(d, opts)[0];
const dep = (o = {}) => ({ startDate: '2025-01-01', tasfyaMonths: 12, payout: 'monthly', principal: E(100000), ratePpm: 16000n, ...o });

// ---------- money ----------
test('parseMoney: western, arabic-indic, grouping, piasters', () => {
  assert.equal(parseMoney('100000'), E(100000));
  assert.equal(parseMoney('100,000'), E(100000));
  assert.equal(parseMoney('١٠٠٬٠٠٠'), E(100000));
  assert.equal(parseMoney('١٢٫٥'), 1250n);
  assert.equal(parseMoney(' 1,234.05 '), 123405n);
});
test('parseMoney rejects ambiguous / invalid input', () => {
  for (const bad of ['', '-5', '1e5', '100,5', '1.234', '12.345', 'abc', '1,00,000', '0x10', '١٠٠،٥']) {
    assert.throws(() => parseMoney(bad), /INVALID_AMOUNT/, bad);
  }
  assert.throws(() => parseMoney('9999999999999999'), /AMOUNT_TOO_LARGE/);
});
test('parseRate: 1.6% -> 16000 ppm, comma refused (never 16%)', () => {
  assert.equal(parseRate('1.6'), 16000n);
  assert.equal(parseRate('3.2%'), 32000n);
  assert.equal(parseRate('١٫٦'), 16000n);
  assert.equal(parseRate('2.125'), 21250n);
  assert.throws(() => parseRate('1,6'), /RATE_USE_DOT/);
  assert.throws(() => parseRate('0'), /RATE_OUT_OF_RANGE/);
  assert.throws(() => parseRate('101'), /RATE_OUT_OF_RANGE/);
  assert.throws(() => parseRate('1.00001'), /INVALID_RATE/);
  assert.equal(formatRate(16000n), '1.6');
  assert.equal(formatRate(30000n), '3');
});
test('divRound: half away from zero', () => {
  assert.equal(divRound(5n, 2n), 3n);
  assert.equal(divRound(4n, 2n), 2n);
  assert.equal(divRound(-5n, 2n), -3n);
  assert.equal(divRound(149n, 100n), 1n);
  assert.equal(divRound(150n, 100n), 2n);
  assert.throws(() => divRound(1n, 0n));
});
test('formatMoney', () => {
  assert.equal(formatMoney(E(1234567)), '1,234,567');
  assert.equal(formatMoney(123405n), '1,234.05');
  assert.equal(formatMoney(-E(3840)), '-3,840');
  assert.equal(formatMoney(E(9600), { sign: true }), '+9,600');
  assert.equal(formatMoney(E(1600), { digits: 'arab' }), '١٬٦٠٠');
});
test('monthly profit is rounded to the nearest pound, half up (Q-8)', () => {
  assert.equal(monthlyProfit(E(100000), 16000n), E(1600));
  assert.equal(monthlyProfit(E(63250), 16000n), E(1012)); // exactly 1,012
  assert.equal(monthlyProfit(E(63270), 16000n), E(1012)); // 1,012.32
  assert.equal(monthlyProfit(E(63290), 16000n), E(1013)); // 1,012.64
  assert.equal(monthlyProfit(E(31250) / 1000n * 1n, 16000n), E(1)); // 31.25 x 1.6% = 0.50 -> 1
  assert.equal(monthlyProfit(E(31), 16000n), 0n); // 0.496 -> 0
});

// ---------- dates ----------
test('addMonths anchored, end of month, leap years', () => {
  assert.equal(addMonths('2024-01-31', 1), '2024-02-29');
  assert.equal(addMonths('2025-01-31', 1), '2025-02-28');
  assert.equal(addMonths('2024-01-31', 2), '2024-03-31'); // anchored: not 03-29
  assert.equal(addMonths('2024-02-29', 12), '2025-02-28');
  assert.equal(addMonths('2024-02-29', 48), '2028-02-29');
  assert.equal(addMonths('2025-12-15', 1), '2026-01-15');
  assert.equal(addMonths('2025-03-31', -1), '2025-02-28');
});
test('wholeMonthsBetween', () => {
  assert.equal(wholeMonthsBetween('2025-01-31', '2025-02-27'), 0);
  assert.equal(wholeMonthsBetween('2025-01-31', '2025-02-28'), 1);
  assert.equal(wholeMonthsBetween('2025-01-15', '2026-01-14'), 11);
  assert.equal(wholeMonthsBetween('2025-01-15', '2026-01-15'), 12);
  assert.equal(wholeMonthsBetween('2025-01-15', '2024-01-15'), 0);
});
test('date validation', () => {
  assert.ok(isValidDate('2024-02-29'));
  assert.ok(!isValidDate('2025-02-29'));
  assert.ok(!isValidDate('2025-13-01'));
  assert.ok(!isValidDate('25-01-01'));
  assert.equal(diffDays('2024-02-28', '2024-03-01'), 2);
});

// ---------- spec examples ----------
test('spec: 100,000 at 1.6% -> 1,600/month, 9,600 in 6 months, 19,200 in 12', () => {
  const c12 = first(dep());
  assert.equal(cycleOrdinary(c12).monthly, E(1600));
  assert.equal(cycleOrdinary(c12).total, E(19200));
  const c6 = first(dep({ tasfyaMonths: 6 }));
  assert.equal(cycleOrdinary(c6).total, E(9600));
});
test('spec: positive Tasfya (+9,600)', () => {
  const t = computeTasfya(first(dep()), E(150000), E(19200));
  assert.equal(t.recalculated, E(28800));
  assert.equal(t.theoretical, E(9600));
  assert.equal(t.settlement, E(9600));
  assert.equal(t.outcome, 'PAY_INVESTOR');
});
test('spec: negative Tasfya (-3,840)', () => {
  const t = computeTasfya(first(dep()), E(80000), E(19200));
  assert.equal(t.recalculated, E(15360));
  assert.equal(t.theoretical, -E(3840));
  assert.equal(t.settlement, -E(3840));
  assert.equal(t.outcome, 'INVESTOR_RETURNS');
});
test('spec: incomplete payments -> company still owes 5,360', () => {
  const t = computeTasfya(first(dep()), E(80000), E(10000));
  assert.equal(t.theoretical, -E(3840));
  assert.equal(t.settlement, E(5360));
  assert.equal(t.unpaidOrdinary, E(9200));
  assert.equal(t.outcome, 'PAY_INVESTOR');
});
test('zero Tasfya when work value equals principal and all paid', () => {
  const t = computeTasfya(first(dep()), E(100000), E(19200));
  assert.equal(t.settlement, 0n);
  assert.equal(t.theoretical, 0n);
  assert.equal(t.outcome, 'NONE');
});
test('6-month Tasfya', () => {
  const c = first(dep({ tasfyaMonths: 6 }));
  const t = computeTasfya(c, E(150000), E(9600));
  assert.equal(t.recalculated, E(14400));
  assert.equal(t.settlement, E(4800));
});
test('spec: multiple deposits, different rates -> 350,000 capital, 8,800/month', () => {
  const a = first(dep({ startDate: '2025-01-01' }));
  const b = first(dep({ startDate: '2025-04-01', principal: E(50000) }));
  const c = first(dep({ startDate: '2025-06-01', principal: E(200000), ratePpm: 32000n }));
  const cap = a.principal + b.principal + c.principal;
  const monthly = [a, b, c].map((x) => cycleOrdinary(x).monthly).reduce((s, x) => s + x, 0n);
  assert.equal(cap, E(350000));
  assert.equal(monthly, E(8800));
  // each keeps its own dates
  assert.equal(b.endDate, '2026-04-01');
  assert.equal(c.endDate, '2026-06-01');
});
test('custom rate', () => {
  const c = first(dep({ ratePpm: parseRate('2.25') }));
  assert.equal(cycleOrdinary(c).monthly, E(2250));
});

// ---------- profit months, cycles & installments ----------
test('a deposit made during a month earns from the next month; on the 1st it earns the whole month', () => {
  assert.equal(firstProfitMonth('2026-01-15'), '2026-02-01');
  assert.equal(firstProfitMonth('2026-01-31'), '2026-02-01');
  assert.equal(firstProfitMonth('2025-12-02'), '2026-01-01');
  assert.equal(firstProfitMonth('2026-01-01'), '2026-01-01');
  assert.equal(monthIndex({ startDate: '2026-01-15' }, '2026-01-20'), 0);
  assert.equal(monthIndex({ startDate: '2026-01-15' }, '2026-02-28'), 0);
  assert.equal(monthIndex({ startDate: '2026-01-15' }, '2027-03-01'), 13);
});
test('owner example: deposit 15 January, Tasfya every 6 months -> February to July, profit paid on the 1st of the next month', () => {
  const d = dep({ startDate: '2026-01-15', tasfyaMonths: 6 });
  const [c1, c2, c3] = buildCycles(d, { until: '2027-02-01' });
  assert.deepEqual([c1.startDate, c1.lastDay, c1.endDate], ['2026-02-01', '2026-07-31', '2026-08-01']);
  assert.deepEqual([c2.startDate, c2.lastDay], ['2026-08-01', '2027-01-31']);
  assert.equal(c3.startDate, '2027-02-01');
  const inst = cycleInstallments(c1, d);
  assert.equal(inst.length, 6);
  assert.deepEqual([inst[0].period, inst[0].dueDate], ['2026-02', '2026-03-01']);
  assert.deepEqual([inst[5].period, inst[5].dueDate], ['2026-07', '2026-08-01']);
});
test('one pay day for everybody, taken from the settings', () => {
  const d1 = dep({ startDate: '2026-01-03' }), d2 = dep({ startDate: '2026-01-28', principal: E(5000) });
  for (const day of [1, 5, 28]) {
    const a = cycleInstallments(first(d1), d1, day), b = cycleInstallments(first(d2), d2, day);
    assert.deepEqual(a.map((i) => i.dueDate), b.map((i) => i.dueDate));
    assert.equal(a[0].dueDate, '2026-03-' + String(day).padStart(2, '0'));
  }
  for (const bad of [0, 29, 31, 1.5, '5']) assert.throws(() => payDayIn('2026-02-01', bad), /INVALID_PAYOUT_DAY/);
});
test('annual installments: one per 12-month cycle; with a 6-month Tasfya one per cycle', () => {
  const d12 = dep({ payout: 'annual' });
  const i12 = cycleInstallments(first(d12), d12);
  assert.equal(i12.length, 1);
  assert.equal(i12[0].amount, E(19200));
  assert.equal(i12[0].dueDate, '2026-01-01');
  const d6 = dep({ payout: 'annual', tasfyaMonths: 6 });
  const i6 = cycleInstallments(first(d6), d6);
  assert.equal(i6.length, 1);
  assert.equal(i6[0].amount, E(9600));
  assert.equal(i6[0].dueDate, '2025-07-01');
});
test('installment status with partial payment', () => {
  const d = dep();
  const st = installmentStatus(cycleInstallments(first(d), d), new Map([[1, E(1600)], [2, E(600)]]), '2025-03-05');
  assert.equal(st[0].status, 'paid');
  assert.equal(st[1].status, 'partial_overdue');
  assert.equal(st[1].remaining, E(1000));
  assert.equal(st[2].status, 'upcoming'); // due 2025-04-01
});
test('accrued to date counts finished months only', () => {
  const d = dep({ payout: 'annual' });
  const [c1, c2] = buildCycles(d, { until: '2026-01-01' });
  assert.equal(accruedToDate(c1, '2025-01-31'), 0n);
  assert.equal(accruedToDate(c1, '2025-02-01'), E(1600));
  assert.equal(accruedToDate(c1, '2025-07-15'), E(9600));
  assert.equal(accruedToDate(c1, '2027-01-01'), E(19200)); // capped at the cycle
  assert.equal(accruedToDate(c2, '2026-03-01'), E(3200));
});

// ---------- rate changes: from the next cycle ----------
test('rate change applies from its cycle on, never before', () => {
  const cs = buildCycles(dep(), { rateChanges: [{ effectiveCycleNo: 2, ratePpm: 32000n }, { effectiveCycleNo: 4, ratePpm: 20000n }], until: '2029-01-01' });
  assert.deepEqual(cs.map((c) => c.ratePpm), [16000n, 32000n, 32000n, 20000n, 20000n]);
});

// ---------- withdrawals: at once ----------
const ctxW = (o = {}) => ({ withdrawals: [], today: '2026-06-20', payoutDay: 1, ...o });
test('partial withdrawal: the profit of its month is on what is left (Q-3b)', () => {
  const d = dep({ startDate: '2025-12-10', tasfyaMonths: 6 }); // profit months: January to June 2026
  const w = { type: 'PARTIAL', amount: E(50000), date: '2026-03-20' };
  assert.equal(checkWithdrawal(d, ctxW(), w), E(50000));
  const [c] = buildCycles(d, { withdrawals: [w], until: '2026-03-20' });
  assert.deepEqual(cycleOrdinary(c).perMonth, [E(1600), E(1600), E(800), E(800), E(800), E(800)]);
  assert.equal(c.principal, E(50000));
  assert.equal(c.cut, false); // the Tasfya still happens
  // Tasfya: work value x rate x months - what was paid
  assert.equal(computeTasfya(c, E(60000), E(6400)).settlement, E(960 * 6 - 6400));
});
test('full withdrawal: no profit for its month and no Tasfya; earlier months stay due (Q-3)', () => {
  const d = dep({ startDate: '2025-12-10', tasfyaMonths: 6 });
  const w = { type: 'FULL', date: '2026-04-02' };
  assert.equal(checkWithdrawal(d, ctxW(), w), E(100000));
  const cs = buildCycles(d, { withdrawals: [w], until: '2027-12-01' });
  assert.equal(cs.length, 1);
  assert.equal(cs[0].cut, true);
  assert.equal(cycleOrdinary(cs[0]).total, E(4800)); // January, February, March
  assert.deepEqual(cycleInstallments(cs[0], d).map((i) => i.dueDate), ['2026-02-01', '2026-03-01', '2026-04-01']);
  assert.throws(() => computeTasfya(cs[0], E(1), 0n), /CYCLE_WITHOUT_TASFYA/);
});
test('full withdrawal in the first month of a new cycle leaves the finished cycle with its Tasfya', () => {
  const d = dep({ startDate: '2025-12-10', tasfyaMonths: 6 });
  const cs = buildCycles(d, { withdrawals: [{ type: 'FULL', date: '2026-07-05' }], until: '2027-12-01' });
  assert.equal(cs.length, 1);
  assert.equal(cs[0].cut, false);
});
test('withdrawal before the first profit month: nothing was earned', () => {
  const d = dep({ startDate: '2026-01-15' });
  const [c] = buildCycles(d, { withdrawals: [{ type: 'FULL', date: '2026-01-20' }], until: '2026-06-01' });
  assert.equal(cycleOrdinary(c).total, 0n);
  assert.deepEqual(cycleInstallments(c, d), []);
});
test('annual payout cut by a full withdrawal pays the finished months only', () => {
  const d = dep({ startDate: '2025-12-10', payout: 'annual' });
  const [c] = buildCycles(d, { withdrawals: [{ type: 'FULL', date: '2026-04-15' }], until: '2026-06-01' });
  const inst = cycleInstallments(c, d);
  assert.equal(inst.length, 1);
  assert.deepEqual([inst[0].amount, inst[0].months, inst[0].dueDate], [E(4800), 3, '2026-04-01']);
});
test('withdrawals that make no sense are refused', () => {
  const d = dep({ startDate: '2025-12-10', tasfyaMonths: 6 });
  const bad = (code, w, o) => assert.throws(() => checkWithdrawal(d, ctxW(o), w), new RegExp(code));
  bad('WITHDRAW_AMOUNT_INVALID', { type: 'PARTIAL', amount: E(100000), date: '2026-03-01' });
  bad('WITHDRAW_AMOUNT_INVALID', { type: 'PARTIAL', amount: 0n, date: '2026-03-01' });
  bad('DATE_IN_FUTURE', { type: 'FULL', date: '2026-06-21' });
  bad('DATE_BEFORE_DEPOSIT', { type: 'FULL', date: '2025-12-09' });
  bad('WITHDRAWAL_BEFORE_LAST', { type: 'FULL', date: '2026-02-01' }, { withdrawals: [{ type: 'PARTIAL', amount: E(1), date: '2026-03-01' }] });
  bad('DEPOSIT_ENDED', { type: 'FULL', date: '2026-04-01' }, { withdrawals: [{ type: 'FULL', date: '2026-03-01' }] });
  // April's profit (installment 4) is already paid: a withdrawal dated in April would make it an overpayment
  bad('PROFIT_PAID_AFTER_WITHDRAWAL', { type: 'FULL', date: '2026-04-10' }, { paidByCycle: new Map([[1, new Map([[4, E(1600)]])]]) });
  bad('PROFIT_PAID_AFTER_WITHDRAWAL', { type: 'PARTIAL', amount: E(50000), date: '2026-04-10' }, { paidByCycle: new Map([[1, new Map([[5, E(1600)]])]]) });
  checkWithdrawal(d, ctxW({ paidByCycle: new Map([[1, new Map([[3, E(1600)]])]]) }), { type: 'FULL', date: '2026-04-10' });
  bad('CYCLE_CLOSED', { type: 'FULL', date: '2026-06-30' }, { today: '2026-07-10', closedCycles: new Set([1]) });
  checkWithdrawal(d, ctxW({ today: '2026-07-10', closedCycles: new Set([1]) }), { type: 'FULL', date: '2026-07-01' });
});

// ---------- fixed monthly expenses ----------
test('fixed expense: due on the pay day of each month; a new amount applies to every unpaid month', () => {
  const ex = { amount: E(500), startMonth: '2026-01', endMonth: null };
  const m = expenseMonths(ex, new Map([['2026-01', E(300)]]), { until: '2026-03-31', today: '2026-03-02', payoutDay: 5 });
  assert.deepEqual(m.map((x) => [x.period, x.dueDate, x.amount, x.status]), [
    ['2026-01', '2026-01-05', E(300), 'paid'], ['2026-02', '2026-02-05', E(500), 'overdue'], ['2026-03', '2026-03-05', E(500), 'upcoming']]);
  assert.equal(expenseMonths({ ...ex, endMonth: '2026-02' }, new Map(), { until: '2026-12-31', today: '2026-12-01' }).length, 2);
  assert.equal(expenseMonths({ ...ex, startMonth: '2027-01' }, new Map(), { until: '2026-12-31', today: '2026-12-01' }).length, 0);
});
test('deposit term validation', () => {
  const ok = { principal: E(1), ratePpm: 16000n, startDate: '2025-01-01', payout: 'monthly', tasfyaMonths: 6 };
  validateDepositTerms(ok);
  assert.throws(() => validateDepositTerms({ ...ok, principal: 0n }), RuleError);
  assert.throws(() => validateDepositTerms({ ...ok, tasfyaMonths: 3 }), RuleError);
  assert.throws(() => validateDepositTerms({ ...ok, payout: 'weekly' }), RuleError);
  assert.throws(() => validateDepositTerms({ ...ok, startDate: '2025-02-30' }));
});

// ---------- settlement movements ----------
test('settlement outstanding and over-payment protection', () => {
  assert.equal(settlementOutstanding(E(9600), E(4000), 0n), E(5600));
  assert.equal(settlementOutstanding(-E(3840), 0n, E(3840)), 0n);
  checkSettlementMovement(E(5600), 'SETTLEMENT_PAYOUT', E(5600));
  assert.throws(() => checkSettlementMovement(E(5600), 'SETTLEMENT_PAYOUT', E(5601)), /EXCEEDS_OUTSTANDING/);
  assert.throws(() => checkSettlementMovement(-E(10), 'SETTLEMENT_PAYOUT', E(1)), /NOTHING_TO_PAY/);
  assert.throws(() => checkSettlementMovement(E(10), 'SETTLEMENT_REFUND', E(1)), /NOTHING_TO_RECEIVE/);
  assert.throws(() => checkSettlementMovement(-E(10), 'SETTLEMENT_REFUND', E(11)), /EXCEEDS_OUTSTANDING/);
  assert.throws(() => checkSettlementMovement(E(10), 'SETTLEMENT_PAYOUT', 0n), /INVALID_AMOUNT/);
});

// ---------- large amounts ----------
test('very large amounts stay exact (beyond 2^53)', () => {
  const big = parseMoney('9,000,000,000,000'); // 9 trillion EGP
  const c = first(dep({ principal: big, ratePpm: parseRate('3.2') }));
  assert.equal(cycleOrdinary(c).monthly, E(288000000000));
  const t = computeTasfya(c, big * 2n, 0n);
  assert.equal(t.recalculated, E(288000000000) * 2n * 12n);
  assert.equal(formatMoney(t.recalculated), '6,912,000,000,000');
});

// ---------- liquidity forecast ----------
test('forecast: refunds never count as cash; shortfall detected; tasfya counted not valued', () => {
  const items = [
    { category: 'PROFIT_DUE', dueDate: '2025-01-01', amount: E(1000) }, // overdue
    { category: 'PROFIT_DUE', dueDate: '2025-01-05', amount: E(2000) },
    { category: 'REFUND_RECEIVABLE', dueDate: '2025-01-03', amount: E(50000) },
    { category: 'EXPENSE_DUE', dueDate: '2025-02-20', amount: E(10000) },
    { category: 'TASFYA_PENDING', dueDate: '2025-01-20', amount: 0n },
  ];
  const f = liquidityForecast(items, E(5000), '2025-01-02');
  assert.equal(f.horizons.d7.overdue, E(1000));
  assert.equal(f.horizons.d7.certainOut, E(2000));
  assert.equal(f.horizons.d7.refundsReceivable, E(50000));
  assert.equal(f.horizons.d7.cashAfter, E(2000));
  assert.equal(f.horizons.d7.shortfall, 0n);
  assert.equal(f.horizons.d30.tasfyaPendingCount, 1);
  assert.equal(f.horizons.d60.shortfall, E(8000));
});

// ---------- property-based tests (seeded, reproducible) ----------
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
const SEED = Number(process.env.PROP_SEED ?? 20261213);

test(`property: Tasfya identities hold for random inputs (seed ${SEED})`, () => {
  const r = rng(SEED);
  for (let i = 0; i < 5000; i++) {
    const principal = BigInt(Math.floor(r() * 1e9)) * 100n + BigInt(Math.floor(r() * 100)) + 1n;
    const ratePpm = BigInt(1 + Math.floor(r() * 100000));
    const months = r() < 0.5 ? 6 : 12;
    const d = dep({ principal, ratePpm, tasfyaMonths: months, startDate: addMonths('2024-01-31', Math.floor(r() * 30)) });
    const c = first(d);
    const ord = cycleOrdinary(c);
    const work = BigInt(Math.floor(r() * 2e9)) * 100n;
    const paid = BigInt(Math.floor(r() * Number(ord.total + 1n)));
    const t = computeTasfya(c, work, paid);
    // settlement = theoretical + unpaid ordinary  (no double counting)
    assert.equal(t.settlement, t.theoretical + (ord.total - paid));
    // work == principal and fully paid -> nothing to settle
    assert.equal(computeTasfya(c, principal, ord.total).settlement, 0n);
    // monotone in work value
    assert.ok(computeTasfya(c, work + 100n, paid).settlement >= t.settlement);
    // installments sum exactly to ordinary total, each due inside the cycle
    const inst = cycleInstallments(c, d);
    assert.equal(inst.reduce((s, x) => s + x.amount, 0n), ord.total);
    assert.equal(inst.at(-1).dueDate, c.endDate);
    assert.ok(inst.every((x) => x.dueDate > c.startDate && x.dueDate <= c.endDate));
  }
});

test(`property: cycles tile the timeline; withdrawals never raise profit and count once (seed ${SEED})`, () => {
  const r = rng(SEED + 1);
  for (let i = 0; i < 1000; i++) {
    const d = dep({ startDate: addMonths('2024-01-01', Math.floor(r() * 40)).slice(0, 8) + String(1 + Math.floor(r() * 28)).padStart(2, '0'), tasfyaMonths: r() < 0.5 ? 6 : 12, payout: r() < 0.5 ? 'monthly' : 'annual' });
    const until = addMonths(d.startDate, 40);
    const withdrawals = [];
    let date = d.startDate, left = d.principal;
    while (r() < 0.6) {
      date = addMonths(date, Math.floor(r() * 10)); if (date > until) break;
      const w = r() < 0.2 ? { type: 'FULL', date } : { type: 'PARTIAL', amount: E(1 + Math.floor(r() * 20000)), date };
      if (w.type === 'PARTIAL' && w.amount >= left) break;
      const taken = checkWithdrawal(d, { withdrawals, today: until, payoutDay: 1 }, w);
      left -= taken; withdrawals.push(w);
      if (w.type === 'FULL') break;
    }
    const cs = buildCycles(d, { withdrawals, until }), plain = buildCycles(d, { until });
    for (let k = 0; k < cs.length; k++) {
      if (k) assert.equal(cs[k].startDate, cs[k - 1].endDate);
      assert.equal(cs[k].startDate, plain[k].startDate);
      assert.ok(cycleOrdinary(cs[k]).total <= cycleOrdinary(plain[k]).total);
      if (cs[k].cut) assert.equal(k, cs.length - 1);
      const inst = cycleInstallments(cs[k], d);
      assert.equal(inst.reduce((s, x) => s + x.amount, 0n), cycleOrdinary(cs[k]).total);
    }
    // independent recomputation, month by month
    let expected = 0n, got = cs.reduce((s, c) => s + cycleOrdinary(c).total, 0n);
    const months = cs.length * d.tasfyaMonths;
    for (let m = 0; m < months; m++) {
      const lastDay = addMonths(firstProfitMonth(d.startDate), m + 1);
      let p = d.principal;
      for (const w of withdrawals) if (w.date < lastDay) p = w.type === 'FULL' ? 0n : p - w.amount;
      expected += monthlyProfit(p, d.ratePpm);
    }
    assert.equal(got, expected);
  }
});

test(`property: money parse/format round-trip (seed ${SEED})`, () => {
  const r = rng(SEED + 2);
  for (let i = 0; i < 3000; i++) {
    const v = BigInt(Math.floor(r() * 1e12)) * 100n + BigInt(Math.floor(r() * 100));
    assert.equal(parseMoney(formatMoney(v)), v);
    assert.equal(parseMoney(formatMoney(v, { digits: 'arab' })), v);
  }
});
