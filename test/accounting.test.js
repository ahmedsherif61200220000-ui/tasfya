import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMoney, parseRate, formatMoney, formatRate, divRound, monthlyProfit } from '../shared/money.js';
import { addMonths, wholeMonthsBetween, isValidDate, diffDays } from '../shared/dates.js';
import {
  buildCycle, cycleOrdinary, cycleInstallments, computeTasfya, settlementOutstanding,
  checkSettlementMovement, installmentStatus, accruedToDate, liquidityForecast, validateDepositTerms, RuleError,
} from '../shared/accounting.js';

const E = (n) => BigInt(n) * 100n; // EGP -> piasters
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
test('monthly profit with rounding to the piaster', () => {
  assert.equal(monthlyProfit(E(100000), 16000n), E(1600));
  assert.equal(monthlyProfit(E(200000), 32000n), E(6400));
  assert.equal(monthlyProfit(3333n, 16000n), 53n); // 53.328 -> 53
  assert.equal(monthlyProfit(3125n, 16000n), 50n); // exactly 50
  assert.equal(monthlyProfit(3157n, 16000n), 51n); // 50.512 -> 51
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
  const c12 = buildCycle(dep(), null);
  assert.equal(cycleOrdinary(c12).monthly, E(1600));
  assert.equal(cycleOrdinary(c12).total, E(19200));
  const c6 = buildCycle(dep({ tasfyaMonths: 6 }), null);
  assert.equal(cycleOrdinary(c6).total, E(9600));
});
test('spec: positive Tasfya (+9,600)', () => {
  const t = computeTasfya(buildCycle(dep(), null), E(150000), E(19200));
  assert.equal(t.recalculated, E(28800));
  assert.equal(t.theoretical, E(9600));
  assert.equal(t.settlement, E(9600));
  assert.equal(t.outcome, 'PAY_INVESTOR');
});
test('spec: negative Tasfya (-3,840)', () => {
  const t = computeTasfya(buildCycle(dep(), null), E(80000), E(19200));
  assert.equal(t.recalculated, E(15360));
  assert.equal(t.theoretical, -E(3840));
  assert.equal(t.settlement, -E(3840));
  assert.equal(t.outcome, 'INVESTOR_RETURNS');
});
test('spec: incomplete payments -> company still owes 5,360', () => {
  const t = computeTasfya(buildCycle(dep(), null), E(80000), E(10000));
  assert.equal(t.theoretical, -E(3840));
  assert.equal(t.settlement, E(5360));
  assert.equal(t.unpaidOrdinary, E(9200));
  assert.equal(t.outcome, 'PAY_INVESTOR');
});
test('zero Tasfya when work value equals principal and all paid', () => {
  const t = computeTasfya(buildCycle(dep(), null), E(100000), E(19200));
  assert.equal(t.settlement, 0n);
  assert.equal(t.theoretical, 0n);
  assert.equal(t.outcome, 'NONE');
});
test('6-month Tasfya', () => {
  const c = buildCycle(dep({ tasfyaMonths: 6 }), null);
  const t = computeTasfya(c, E(150000), E(9600));
  assert.equal(t.recalculated, E(14400));
  assert.equal(t.settlement, E(4800));
});
test('spec: multiple deposits, different rates -> 350,000 capital, 8,800/month', () => {
  const a = buildCycle(dep({ startDate: '2025-01-01' }), null);
  const b = buildCycle(dep({ startDate: '2025-04-01', principal: E(50000) }), null);
  const c = buildCycle(dep({ startDate: '2025-06-01', principal: E(200000), ratePpm: 32000n }), null);
  const cap = a.principal + b.principal + c.principal;
  const monthly = [a, b, c].map((x) => cycleOrdinary(x).monthly).reduce((s, x) => s + x, 0n);
  assert.equal(cap, E(350000));
  assert.equal(monthly, E(8800));
  // each keeps its own dates
  assert.equal(b.endDate, '2026-04-01');
  assert.equal(c.endDate, '2026-06-01');
});
test('custom rate', () => {
  const c = buildCycle(dep({ ratePpm: parseRate('2.25') }), null);
  assert.equal(cycleOrdinary(c).monthly, E(2250));
});

// ---------- cycles & installments ----------
test('cycle chain: dates anchored on deposit date, end of month', () => {
  const d = dep({ startDate: '2024-08-31', tasfyaMonths: 6 });
  const c1 = buildCycle(d, null);
  const c2 = buildCycle(d, c1);
  const c3 = buildCycle(d, c2);
  assert.deepEqual([c1.startDate, c1.endDate], ['2024-08-31', '2025-02-28']);
  assert.deepEqual([c2.startDate, c2.endDate], ['2025-02-28', '2025-08-31']);
  assert.equal(c3.endDate, '2026-02-28');
});
test('monthly installments', () => {
  const d = dep({ startDate: '2024-01-31' });
  const inst = cycleInstallments(buildCycle(d, null), d);
  assert.equal(inst.length, 12);
  assert.equal(inst[0].dueDate, '2024-02-29');
  assert.equal(inst[1].dueDate, '2024-03-31');
  assert.ok(inst.every((i) => i.amount === E(1600)));
});
test('annual installments: one per 12-month cycle; with 6-month Tasfya due at cycle end', () => {
  const d12 = dep({ payout: 'annual' });
  const i12 = cycleInstallments(buildCycle(d12, null), d12);
  assert.equal(i12.length, 1);
  assert.equal(i12[0].amount, E(19200));
  assert.equal(i12[0].dueDate, '2026-01-01');
  const d6 = dep({ payout: 'annual', tasfyaMonths: 6 });
  const i6 = cycleInstallments(buildCycle(d6, null), d6);
  assert.equal(i6.length, 1);
  assert.equal(i6[0].amount, E(9600));
  assert.equal(i6[0].dueDate, '2025-07-01');
});
test('installment status with partial payment', () => {
  const d = dep();
  const inst = cycleInstallments(buildCycle(d, null), d);
  const st = installmentStatus(inst, new Map([[1, E(1600)], [2, E(600)]]), '2025-03-05');
  assert.equal(st[0].status, 'paid');
  assert.equal(st[1].status, 'partial_overdue');
  assert.equal(st[1].remaining, E(1000));
  assert.equal(st[2].status, 'upcoming'); // due 2025-04-01
});
test('accrued to date counts whole months only', () => {
  const d = dep({ payout: 'annual' });
  const c = buildCycle(d, null);
  assert.equal(accruedToDate(c, d, '2025-01-31'), 0n);
  assert.equal(accruedToDate(c, d, '2025-02-01'), E(1600));
  assert.equal(accruedToDate(c, d, '2025-07-15'), E(9600));
  assert.equal(accruedToDate(c, d, '2027-01-01'), E(19200)); // capped at cycle length
  const c2 = buildCycle(d, c);
  assert.equal(accruedToDate(c2, d, '2026-03-01'), E(3200));
});

// ---------- term changes (take effect at cycle boundary) ----------
test('partial withdrawal reduces next cycle principal; history untouched', () => {
  const d = dep();
  const c1 = buildCycle(d, null);
  const c2 = buildCycle(d, c1, [{ effectiveCycleNo: 2, type: 'WITHDRAW_PARTIAL', amount: E(30000) }]);
  assert.equal(c1.principal, E(100000));
  assert.equal(c2.principal, E(70000));
  assert.equal(cycleOrdinary(c2).monthly, E(1120));
});
test('full withdrawal ends the deposit', () => {
  const d = dep();
  const c1 = buildCycle(d, null);
  assert.equal(buildCycle(d, c1, [{ effectiveCycleNo: 2, type: 'WITHDRAW_FULL' }]), null);
});
test('rate change effective from next cycle only', () => {
  const d = dep();
  const c1 = buildCycle(d, null);
  const c2 = buildCycle(d, c1, [{ effectiveCycleNo: 2, type: 'RATE', ratePpm: 32000n }]);
  assert.equal(c1.ratePpm, 16000n);
  assert.equal(c2.ratePpm, 32000n);
  const c3 = buildCycle(d, c2);
  assert.equal(c3.ratePpm, 32000n);
});
test('invalid term changes are refused', () => {
  const d = dep();
  const c1 = buildCycle(d, null);
  assert.throws(() => buildCycle(d, c1, [{ effectiveCycleNo: 2, type: 'WITHDRAW_PARTIAL', amount: E(100000) }]), /WITHDRAW_AMOUNT_INVALID/);
  assert.throws(() => buildCycle(d, c1, [{ effectiveCycleNo: 3, type: 'RATE', ratePpm: 1n }]), /CHANGE_WRONG_CYCLE/);
  assert.throws(() => buildCycle(d, null, [{ effectiveCycleNo: 1, type: 'RATE', ratePpm: 1n }]), /CHANGE_ON_FIRST_CYCLE/);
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
  const c = buildCycle(dep({ principal: big, ratePpm: parseRate('3.2') }), null);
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
    { category: 'CAPITAL_WITHDRAWAL', dueDate: '2025-02-20', amount: E(10000) },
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
    const c = buildCycle(d, null);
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

test(`property: cycles tile the timeline with no gaps or overlaps (seed ${SEED})`, () => {
  const r = rng(SEED + 1);
  for (let i = 0; i < 300; i++) {
    const d = dep({ startDate: addMonths('2024-01-29', Math.floor(r() * 40)), tasfyaMonths: r() < 0.5 ? 6 : 12 });
    let prev = null;
    let principal = d.principal;
    for (let n = 1; n <= 10; n++) {
      const changes = [];
      if (n > 1 && r() < 0.3 && principal > E(2)) { const a = E(1); changes.push({ effectiveCycleNo: n, type: 'WITHDRAW_PARTIAL', amount: a }); principal -= a; }
      const c = buildCycle(d, prev, changes);
      if (prev) assert.equal(c.startDate, prev.endDate);
      assert.equal(c.principal, principal);
      assert.ok(c.endDate > c.startDate);
      prev = c;
    }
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
