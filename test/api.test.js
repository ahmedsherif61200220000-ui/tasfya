import { test } from 'node:test';
import assert from 'node:assert/strict';
import { env, E } from './helpers.js';

const profit = (depositId, installmentNo, amount, cycleNo = 1) => ({ kind: 'PROFIT', depositId, cycleNo, installmentNo, amount: E(amount) });
const err = (r, status, code) => { assert.equal(r.data?.error, code, `${r.status} ${JSON.stringify(r.data)}`); assert.equal(r.status, status); };
const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; };

// ------------------------------------------------------------------ accounting through the API
test('spec example: Ahmed, three deposits -> 350,000 capital and 8,800 / month', async () => {
  const e = await env('2025-06-02T09:00:00Z');
  const id = await e.investor('أحمد علي', '01001234567');
  await e.deposit(id, { startDate: '2025-01-01' });
  await e.deposit(id, { startDate: '2025-04-01', principal: E(50000) });
  await e.deposit(id, { startDate: '2025-06-01', principal: E(200000), ratePercent: '3.2' });
  const d = await e.detail(id);
  assert.equal(d.totals.activePrincipal, E(350000));
  assert.equal(d.totals.monthlyProfit, E(8800));
  assert.deepEqual(d.deposits.map((x) => x.currentCycle.endDate), ['2026-01-01', '2026-04-01', '2026-06-01']);
  const l = ok(await e.a('GET', '/api/investors')).investors;
  assert.deepEqual([l.length, l[0].name, l[0].totals.activePrincipal, l[0].depositCount], [1, 'أحمد علي', E(350000), 3]);
});
test('deposit in mid-month: profit from the next month, paid on the pay day after it, Tasfya after 6 whole months', async () => {
  const e = await env('2025-03-01T09:00:00Z');
  const dep = await e.deposit(await e.investor(), { startDate: '2025-01-15', tasfyaMonths: 6 });
  const d = (await e.detail((await e.t.q.get('SELECT investor_id FROM tasfya.deposits WHERE id = $1', dep)).investor_id)).deposits[0];
  const c = d.cycles[0];
  assert.deepEqual([c.startDate, c.lastDay, c.endDate], ['2025-02-01', '2025-07-31', '2025-08-01']);
  assert.deepEqual(c.installments.map((i) => [i.period, i.dueDate]).slice(0, 2), [['2025-02', '2025-03-01'], ['2025-03', '2025-04-01']]);
  assert.equal(c.installments.length, 6);
  assert.equal(c.installments[0].status, 'overdue');
});
test('double payment: both admins pay the same installment at the same time -> exactly one succeeds', async () => {
  const e = await env('2025-03-05T09:00:00Z');
  const id = await e.investor('منى حسن');
  const dep = await e.deposit(id);
  const rs = await Promise.all([e.pay(e.a, profit(dep, 1, 1600), '2025-03-05'), e.pay(e.b, profit(dep, 1, 1600), '2025-03-05')]);
  assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409]);
  err(rs.find((r) => r.status === 409), 409, 'ALREADY_PAID');
  assert.equal((await e.detail(id)).deposits[0].cycles[0].installments[0].paid, E(1600));
});
test('idempotency: a retried request (lost connection) is not recorded twice, even though its note is encrypted anew', async () => {
  const e = await env('2025-03-05T09:00:00Z');
  const id = await e.investor('كريم سمير');
  const dep = await e.deposit(id);
  const body = { items: [profit(dep, 1, 600)], businessDate: '2025-03-05', note: 'سلمتها بنفسي' };
  const key = 'retry-key-0000000001';
  const r1 = ok(await e.a('POST', '/api/payments', { body, idem: key })), r2 = ok(await e.a('POST', '/api/payments', { body, idem: key }));
  assert.equal(r2.replay, true);
  assert.equal(r1.entries[0].receipt_no, r2.entries[0].receipt_no);
  assert.equal((await e.detail(id)).deposits[0].cycles[0].installments[0].paid, E(600));
  err(await e.b('POST', '/api/payments', { body, idem: key }), 409, 'IDEMPOTENCY_KEY_REUSED'); // same key, other user
  err(await e.a('POST', '/api/payments', { body: { ...body, items: [profit(dep, 2, 600)] }, idem: key }), 409, 'IDEMPOTENCY_KEY_REUSED'); // RT-05: different body
});
test('partial payments, over-payment refused, atomic batch (all or nothing)', async () => {
  const e = await env('2025-04-10T09:00:00Z');
  const id = await e.investor('هالة فؤاد');
  const dep = await e.deposit(id);
  const pay = (items, date = '2025-04-10') => e.pay(e.a, items, date);
  ok(await pay(profit(dep, 1, 1000)));
  err(await pay(profit(dep, 1, 601)), 409, 'EXCEEDS_REMAINING');
  err(await pay([profit(dep, 2, 1600), profit(dep, 99, 1)]), 404, 'NOT_FOUND');
  err(await pay([profit(dep, 2, 1000), profit(dep, 2, 601)]), 409, 'EXCEEDS_REMAINING'); // twice in one batch
  const inst = (await e.detail(id)).deposits[0].cycles[0].installments;
  assert.equal(inst[0].paid, E(1000)); assert.equal(inst[0].status, 'partial_overdue');
  assert.equal(inst[1].paid, '0');
  err(await pay(profit(dep, 2, 1), '2025-04-11'), 400, 'DATE_IN_FUTURE'); // the server clock decides, not the phone
});
test('full Tasfya flow: incomplete payments example (5,360), closed cycle protected, correction traced', async () => {
  const e = await env();
  const id = await e.investor('سامي رزق');
  const dep = await e.deposit(id, { payout: 'annual' });
  const url = `/api/deposits/${dep}/cycles/1`;
  await e.jump('2025-06-01T09:00:00Z');
  ok(await e.pay(e.a, profit(dep, 1, 10000), '2025-06-01'));
  err(await e.a('POST', url + '/close', { body: { workValue: E(80000), expectedSettlement: E(5360) } }), 409, 'CYCLE_NOT_ENDED');
  await e.jump('2026-01-02T09:00:00Z');
  const d1 = await e.detail(id);
  assert.equal(d1.deposits[0].cycles.length, 2, 'the new cycle exists without any action');
  assert.equal(d1.deposits[0].cycles[0].state, 'awaiting_tasfya');
  const f = ok(await e.a('POST', url + '/preview', { body: { workValue: E(80000) } })).figures;
  assert.deepEqual([f.recalculated, f.theoretical, f.settlement], [E(15360), '-' + E(3840), E(5360)]);
  ok(await e.pay(e.b, profit(dep, 1, 1000), '2026-01-02')); // the other admin pays meanwhile -> stale confirmation refused
  const stale = await e.a('POST', url + '/close', { body: { workValue: E(80000), expectedSettlement: E(5360) } });
  err(stale, 409, 'FIGURES_CHANGED'); assert.equal(stale.data.details.settlement, E(4360));
  err(await e.a('POST', `/api/deposits/${dep}/cycles/2/close`, { body: { workValue: E(1), expectedSettlement: '0' } }), 409, 'CYCLE_NOT_ENDED');
  ok(await e.a('POST', url + '/close', { body: { workValue: E(80000), expectedSettlement: E(4360) } }));
  err(await e.a('POST', url + '/close', { body: { workValue: E(80000), expectedSettlement: E(4360) } }), 409, 'ALREADY_CLOSED');
  err(await e.pay(e.a, profit(dep, 1, 1), '2026-01-02'), 409, 'CYCLE_CLOSED');
  const entry = (await e.detail(id)).ledger.find((l) => l.kind === 'PROFIT');
  err(await e.a('POST', `/api/ledger/${entry.id}/reverse`, { body: { reason: 'محاولة تعديل' } }), 409, 'CYCLE_CLOSED'); // stopped by the database itself
  const settle = (kind, n) => e.pay(e.a, { kind, depositId: dep, cycleNo: 1, amount: E(n) }, '2026-01-02');
  err(await settle('SETTLEMENT_PAYOUT', 4361), 409, 'EXCEEDS_OUTSTANDING');
  err(await settle('SETTLEMENT_REFUND', 1), 409, 'NOTHING_TO_RECEIVE');
  ok(await settle('SETTLEMENT_PAYOUT', 4000));
  let cyc = (await e.detail(id)).deposits[0].cycles[0];
  assert.equal(cyc.settlement.outstanding, E(360));
  // explicit correction: the payout belongs to this closure, so it is reversed first (red-team RT-06)
  const reason = 'قيمة العمل الصحيحة 150,000 وليس 80,000';
  const reopen = (body) => e.a('POST', `/api/closures/${cyc.closure.id}/reverse`, { body });
  err(await reopen({}), 400, 'REASON_REQUIRED');
  err(await reopen({ reason }), 409, 'SETTLEMENT_MOVEMENTS_EXIST');
  const payout = (await e.detail(id)).ledger.find((l) => l.kind === 'SETTLEMENT_PAYOUT');
  ok(await e.a('POST', `/api/ledger/${payout.id}/reverse`, { body: { reason } }));
  err(await e.a('POST', `/api/ledger/${payout.id}/reverse`, { body: { reason } }), 409, 'ALREADY_REVERSED');
  ok(await reopen({ reason }));
  assert.equal((await e.detail(id)).totals.owedToInvestor, E(8200)); // 19,200 ordinary - 11,000 paid
  err(await e.pay(e.a, profit(dep, 1, 8201), '2026-01-02'), 409, 'EXCEEDS_REMAINING');
  ok(await e.a('POST', url + '/close', { body: { workValue: E(150000), expectedSettlement: E(28800 - 11000) } }));
  cyc = (await e.detail(id)).deposits[0].cycles[0];
  assert.equal(cyc.settlement.outstanding, E(17800));
  const audit = ok(await e.a('GET', `/api/audit?investor=${id}`)).entries;
  assert.ok(audit.some((x) => x.entity_type === 'closure_reversals' && x.after_json.includes('قيمة العمل الصحيحة')), 'the reason is readable on the phone');
  assert.equal(await e.cash(), BigInt(E(100000 - 11000)));
});
