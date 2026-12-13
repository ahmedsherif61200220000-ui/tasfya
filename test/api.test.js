import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestServer, E } from './helpers.js';
import { verifyBackupFile, restoreBackup, listBackups, retentionKeep } from '../server/backup.js';
import { openDb, migrate, q as makeQ, SCHEMA_VERSION } from '../server/db.js';
import { verifyAuditChain } from '../server/audit.js';

// Each test gets its own server; time only moves forward (as on a real server); after a jump the admins log in again.
let t, a, b; // a, b: the two admins of the current test
async function env(tc, start = '2025-01-01T09:00:00Z') {
  t = await startTestServer({ start });
  t.addUser('ahmed'); t.addUser('sara'); t.addUser('viewer', 'viewer');
  a = await t.login('ahmed', 'phone-A');
  b = await t.login('sara', 'phone-B');
  tc.after(() => t.close());
}
async function jump(iso) { t.setNow(iso); a = await t.login('ahmed', 'phone-A'); b = await t.login('sara', 'phone-B'); }

async function newInvestor(c, name = 'أحمد محمود', phone) {
  const r = await c('POST', '/api/investors', { body: { name, phone } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.investor.id;
}
async function newDeposit(c, investorId, o = {}) {
  const r = await c('POST', '/api/deposits', { body: { investorId, principal: E(100000), ratePercent: '1.6', startDate: '2025-01-01', payout: 'monthly', tasfyaMonths: 12, ...o } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.deposit.id;
}
const detail = async (c, id) => (await c('GET', `/api/investors/${id}`)).data;

// ------------------------------------------------------------------ auth
test('auth: wrong password / wrong TOTP / unknown user all give the same error; lockout after 5', async (tc) => {
  await env(tc);
  t.addUser('locky');
  const bad = (body) => t.request('POST', '/api/auth/login', { body, idem: false });
  assert.equal((await bad({ username: 'nobody', password: 'x', totp: '000000' })).data.error, 'INVALID_CREDENTIALS');
  assert.equal((await bad({ username: 'locky', password: 'correct horse battery', totp: '000000' })).data.error, 'INVALID_CREDENTIALS');
  for (let i = 0; i < 4; i++) await bad({ username: 'locky', password: 'wrong-password', totp: '000000' });
  const r = await bad({ username: 'locky', password: 'correct horse battery', totp: t.totp('locky') });
  assert.equal(r.status, 429); // throttled even with the right credentials
  assert.equal(r.data.error, 'TOO_MANY_ATTEMPTS');
});
test('auth: no session -> 401; viewer cannot write', async (tc) => {
  await env(tc);
  assert.equal((await t.request('GET', '/api/dashboard')).status, 401);
  const v = await t.login('viewer');
  assert.equal((await v('GET', '/api/dashboard')).status, 200);
  assert.equal((await v('POST', '/api/investors', { body: { name: 'X Y' } })).status, 403);
});
test('auth: a stolen cookie without the PIN-protected session proof is useless', async (tc) => {
  await env(tc);
  assert.equal((await t.request('GET', '/api/dashboard', { cookie: a.cookie })).status, 401);
  assert.equal((await t.request('GET', '/api/dashboard', { cookie: a.cookie, headers: { 'x-session-proof': b.proof } })).status, 401);
  assert.equal((await a('GET', '/api/dashboard')).status, 200);
});
test('auth: TOTP code cannot be replayed', async (tc) => {
  await env(tc);
  t.addUser('replay');
  const body = { username: 'replay', password: 'correct horse battery', totp: t.totp('replay') };
  assert.equal((await t.request('POST', '/api/auth/login', { body, idem: false })).status, 200);
  assert.equal((await t.request('POST', '/api/auth/login', { body, idem: false })).status, 401);
});
test('security: CSRF defences (JSON only, same origin) and headers', async (tc) => {
  await env(tc);
  const r1 = await a('POST', '/api/investors', { body: { name: 'Test' }, headers: { 'content-type': 'text/plain' } });
  assert.equal(r1.status, 415);
  const r2 = await a('POST', '/api/investors', { body: { name: 'Test' }, headers: { origin: 'https://evil.example' } });
  assert.equal(r2.status, 403);
  const r3 = await a('GET', '/api/dashboard');
  assert.match(r3.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(r3.headers.get('x-frame-options'), 'DENY');
  assert.equal((await a('POST', '/api/investors', { body: { name: 'Test' }, idem: false })).data.error, 'IDEMPOTENCY_KEY_REQUIRED');
});
test('security: static files cannot escape the public folder', async (tc) => {
  await env(tc);
  for (const p of ['/../server/config.js', '/%2e%2e/server/config.js', '/shared/../server/crypto.js', '/..%5cserver%5ccrypto.js']) {
    const r = await t.request('GET', p);
    assert.ok(r.status === 404 || r.status === 500 || (typeof r.data === 'string' && r.data.includes('<!doctype html')), `${p} -> ${r.status}`);
    assert.ok(!(typeof r.data === 'string' && r.data.includes('createMasterKey')));
  }
});
test('security: session revocation (lost phone) takes effect immediately', async (tc) => {
  await env(tc);
  const lost = await t.login('sara', 'lost-phone');
  assert.equal((await lost('GET', '/api/dashboard')).status, 200);
  const sessions = (await a('GET', '/api/sessions')).data.sessions;
  const s = sessions.find((x) => x.device_label === 'lost-phone');
  assert.equal((await a('POST', `/api/sessions/${s.id}/revoke`, { body: { reason: 'هاتف ضائع' } })).status, 200);
  assert.equal((await lost('GET', '/api/dashboard')).status, 401);
});

// ------------------------------------------------------------------ accounting through the API
test('spec example: Ahmed, three deposits -> 350,000 capital and 8,800 / month', async (tc) => {
  await env(tc, '2025-06-02T09:00:00Z');
  const id = await newInvestor(a, 'أحمد علي', '01001234567');
  await newDeposit(a, id, { startDate: '2025-01-01' });
  await newDeposit(a, id, { startDate: '2025-04-01', principal: E(50000) });
  await newDeposit(b, id, { startDate: '2025-06-01', principal: E(200000), ratePercent: '3.2' });
  const d = await detail(a, id);
  assert.equal(d.totals.activePrincipal, E(350000));
  assert.equal(d.totals.monthlyProfit, E(8800));
  assert.equal(d.deposits.length, 3);
  assert.deepEqual(d.deposits.map((x) => x.currentCycle.endDate), ['2026-01-01', '2026-04-01', '2026-06-01']);
  const search = (await a('GET', '/api/investors?q=' + encodeURIComponent('احمد'))).data.investors; // أ/ا normalised
  assert.ok(search.some((x) => x.id === id));
  const byPhone = (await a('GET', '/api/investors?q=0100123')).data.investors;
  assert.ok(byPhone.some((x) => x.id === id));
});

test('double payment: both admins pay the same installment at the same time -> exactly one succeeds', async (tc) => {
  await env(tc, '2025-03-05T09:00:00Z');
  const id = await newInvestor(a, 'منى حسن');
  const dep = await newDeposit(a, id, { startDate: '2025-01-01' });
  const item = { kind: 'PROFIT', depositId: dep, cycleNo: 1, installmentNo: 1, amount: E(1600) };
  const [r1, r2] = await Promise.all([
    a('POST', '/api/payments', { body: { items: [item], businessDate: '2025-03-05' } }),
    b('POST', '/api/payments', { body: { items: [item], businessDate: '2025-03-05' } }),
  ]);
  const codes = [r1.status, r2.status].sort();
  assert.deepEqual(codes, [200, 409]);
  assert.equal([r1, r2].find((r) => r.status === 409).data.error, 'ALREADY_PAID');
  const inst = (await detail(a, id)).deposits[0].cycles[0].installments[0];
  assert.equal(inst.paid, E(1600));
});

test('idempotency: a retried request (lost connection) is not recorded twice', async (tc) => {
  await env(tc, '2025-03-05T09:00:00Z');
  const id = await newInvestor(a, 'كريم سمير');
  const dep = await newDeposit(a, id, { startDate: '2025-01-01' });
  const body = { items: [{ kind: 'PROFIT', depositId: dep, cycleNo: 1, installmentNo: 1, amount: E(600) }], businessDate: '2025-03-05' };
  const r1 = await a('POST', '/api/payments', { body, idem: 'retry-key-0000000001' });
  const r2 = await a('POST', '/api/payments', { body, idem: 'retry-key-0000000001' });
  assert.equal(r1.status, 200); assert.equal(r2.status, 200);
  assert.equal(r2.data.replay, true);
  assert.equal(r1.data.entries[0].receipt_no, r2.data.entries[0].receipt_no);
  assert.equal((await detail(a, id)).deposits[0].cycles[0].installments[0].paid, E(600));
  // same key, other user -> refused
  assert.equal((await b('POST', '/api/payments', { body, idem: 'retry-key-0000000001' })).status, 409);
});

test('partial payments, over-payment refused, atomic batch (all or nothing)', async (tc) => {
  await env(tc, '2025-04-10T09:00:00Z');
  const id = await newInvestor(a, 'هالة فؤاد');
  const dep = await newDeposit(a, id, { startDate: '2025-01-01' });
  const pay = (items) => a('POST', '/api/payments', { body: { items, businessDate: '2025-04-10' } });
  assert.equal((await pay([{ kind: 'PROFIT', depositId: dep, cycleNo: 1, installmentNo: 1, amount: E(1000) }])).status, 200);
  const over = await pay([{ kind: 'PROFIT', depositId: dep, cycleNo: 1, installmentNo: 1, amount: E(601) }]);
  assert.equal(over.data.error, 'EXCEEDS_REMAINING');
  // batch: first item valid, second invalid -> nothing saved
  const batch = await pay([{ kind: 'PROFIT', depositId: dep, cycleNo: 1, installmentNo: 2, amount: E(1600) }, { kind: 'PROFIT', depositId: dep, cycleNo: 1, installmentNo: 99, amount: E(1) }]);
  assert.equal(batch.status, 404);
  const inst = (await detail(a, id)).deposits[0].cycles[0].installments;
  assert.equal(inst[0].paid, E(1000)); assert.equal(inst[0].status, 'partial_overdue');
  assert.equal(inst[1].paid, '0');
  // future date refused (server clock decides, not the phone)
  assert.equal((await a('POST', '/api/payments', { body: { items: [{ kind: 'PROFIT', depositId: dep, cycleNo: 1, installmentNo: 2, amount: E(1) }], businessDate: '2025-04-11' } })).data.error, 'DATE_IN_FUTURE');
});

test('full Tasfya flow: incomplete payments example (5,360), closed cycle protected, correction traced', async (tc) => {
  await env(tc, '2025-01-01T09:00:00Z');
  const id = await newInvestor(a, 'سامي رزق');
  const dep = await newDeposit(a, id, { startDate: '2025-01-01', payout: 'annual' });
  await jump('2025-06-01T09:00:00Z');
  await a('POST', '/api/payments', { body: { items: [{ kind: 'PROFIT', depositId: dep, cycleNo: 1, installmentNo: 1, amount: E(10000) }], businessDate: '2025-06-01' } });
  let cyc = (await detail(a, id)).deposits[0].cycles[0];
  // not ended yet
  assert.equal((await a('POST', `/api/cycles/${cyc.id}/close`, { body: { workValue: E(80000), expectedSettlement: E(5360) } })).data.error, 'CYCLE_NOT_ENDED');
  await jump('2026-01-02T09:00:00Z');
  const d1 = await detail(a, id);
  assert.equal(d1.deposits[0].cycles.length, 2, 'new cycle opened automatically');
  assert.equal(d1.deposits[0].cycles[0].state, 'awaiting_tasfya');
  const prev = await a('POST', `/api/cycles/${cyc.id}/preview`, { body: { workValue: E(80000) } });
  assert.equal(prev.data.figures.recalculated, E(15360));
  assert.equal(prev.data.figures.theoretical, '-' + E(3840));
  assert.equal(prev.data.figures.settlement, E(5360));
  // the other admin pays meanwhile -> stale confirmation refused
  await b('POST', '/api/payments', { body: { items: [{ kind: 'PROFIT', depositId: dep, cycleNo: 1, installmentNo: 1, amount: E(1000) }], businessDate: '2026-01-02' } });
  const stale = await a('POST', `/api/cycles/${cyc.id}/close`, { body: { workValue: E(80000), expectedSettlement: E(5360) } });
  assert.equal(stale.data.error, 'FIGURES_CHANGED');
  assert.equal(stale.data.details.settlement, E(4360));
  const ok = await a('POST', `/api/cycles/${cyc.id}/close`, { body: { workValue: E(80000), expectedSettlement: E(4360) } });
  assert.equal(ok.status, 200);
  // closed cycle is protected
  const late = await a('POST', '/api/payments', { body: { items: [{ kind: 'PROFIT', depositId: dep, cycleNo: 1, installmentNo: 1, amount: E(1) }], businessDate: '2026-01-02' } });
  assert.equal(late.data.error, 'CYCLE_CLOSED');
  const profitEntry = (await detail(a, id)).ledger.find((l) => l.kind === 'PROFIT');
  assert.equal((await a('POST', `/api/ledger/${profitEntry.id}/reverse`, { body: { reason: 'محاولة تعديل' } })).data.error, 'CYCLE_CLOSED');
  // settlement payout: cannot exceed
  assert.equal((await a('POST', '/api/payments', { body: { items: [{ kind: 'SETTLEMENT_PAYOUT', depositId: dep, cycleNo: 1, amount: E(4361) }], businessDate: '2026-01-02' } })).data.error, 'EXCEEDS_OUTSTANDING');
  assert.equal((await a('POST', '/api/payments', { body: { items: [{ kind: 'SETTLEMENT_REFUND', depositId: dep, cycleNo: 1, amount: E(1) }], businessDate: '2026-01-02' } })).data.error, 'NOTHING_TO_RECEIVE');
  assert.equal((await a('POST', '/api/payments', { body: { items: [{ kind: 'SETTLEMENT_PAYOUT', depositId: dep, cycleNo: 1, amount: E(4000) }], businessDate: '2026-01-02' } })).status, 200);
  cyc = (await detail(a, id)).deposits[0].cycles[0];
  assert.equal(cyc.settlement.outstanding, E(360));
  // explicit correction: reverse the closure with a reason, then close again with the right work value
  const shortReason = await a('POST', `/api/closures/${cyc.closure.id}/reverse`, { body: { reason: 'خطأ' } });
  assert.equal(shortReason.data.error, 'REASON_REQUIRED_LONG');
  // the 4,000 already paid out belongs to this closure: it must be reversed first (red-team RT-06)
  const reason = 'قيمة العمل الصحيحة 150,000 وليس 80,000';
  assert.equal((await a('POST', `/api/closures/${cyc.closure.id}/reverse`, { body: { reason } })).data.error, 'SETTLEMENT_MOVEMENTS_EXIST');
  const payout = (await detail(a, id)).ledger.find((l) => l.kind === 'SETTLEMENT_PAYOUT');
  assert.equal((await a('POST', `/api/ledger/${payout.id}/reverse`, { body: { reason } })).status, 200);
  assert.equal((await a('POST', `/api/closures/${cyc.closure.id}/reverse`, { body: { reason } })).status, 200);
  const re = await a('POST', `/api/cycles/${cyc.id}/close`, { body: { workValue: E(150000), expectedSettlement: E(28800 - 11000) } });
  assert.equal(re.status, 200, JSON.stringify(re.data));
  cyc = (await detail(a, id)).deposits[0].cycles[0];
  assert.equal(cyc.settlement.outstanding, E(17800)); // the new figure, owed in full again: the old payout was reversed
  const audit = (await a('GET', `/api/audit?investor=${id}`)).data.entries;
  assert.ok(audit.some((e) => e.entity_type === 'closure_reversals'));
});

test('negative Tasfya: investor returns money; refunds are not counted as cash until received', async (tc) => {
  await env(tc, '2025-01-01T09:00:00Z');
  const id = await newInvestor(a, 'نادر يوسف');
  const dep = await newDeposit(a, id, { startDate: '2025-01-01', payout: 'annual' });
  await jump('2026-01-01T10:00:00Z');
  await a('POST', '/api/payments', { body: { items: [{ kind: 'PROFIT', depositId: dep, cycleNo: 1, installmentNo: 1, amount: E(19200) }], businessDate: '2026-01-01' } });
  const cyc = (await detail(a, id)).deposits[0].cycles[0];
  assert.equal((await a('POST', `/api/cycles/${cyc.id}/close`, { body: { workValue: E(80000), expectedSettlement: '-' + E(3840) } })).status, 200);
  const cashBefore = BigInt((await a('GET', '/api/dashboard')).data.cash);
  const fc = (await a('GET', '/api/forecast')).data;
  assert.ok(BigInt(fc.horizons.d7.refundsReceivable) >= BigInt(E(3840)));
  assert.equal(fc.cashBalance, cashBefore.toString());
  assert.equal((await a('POST', '/api/payments', { body: { items: [{ kind: 'SETTLEMENT_REFUND', depositId: dep, cycleNo: 1, amount: E(3840) }], businessDate: '2026-01-01' } })).status, 200);
  assert.equal(BigInt((await a('GET', '/api/dashboard')).data.cash), cashBefore + BigInt(E(3840)));
});

test('wrong amount (500,000 instead of 50,000): cancel with reason, history kept, cash corrected', async (tc) => {
  await env(tc, '2025-02-01T09:00:00Z');
  const cash0 = BigInt((await a('GET', '/api/dashboard')).data.cash);
  const id = await newInvestor(a, 'ليلى عادل');
  const dep = await newDeposit(a, id, { startDate: '2025-02-01', principal: E(500000) });
  assert.equal(BigInt((await a('GET', '/api/dashboard')).data.cash), cash0 + BigInt(E(500000)));
  assert.equal((await a('POST', `/api/deposits/${dep}/cancel`, { body: { reason: 'المبلغ الصحيح 50,000' } })).status, 200);
  await newDeposit(a, id, { startDate: '2025-02-01', principal: E(50000) });
  const d = await detail(a, id);
  assert.equal(d.totals.activePrincipal, E(50000));
  assert.equal(d.deposits.find((x) => x.id === dep).status, 'cancelled');
  assert.equal(d.ledger.filter((l) => l.kind === 'CAPITAL_IN').length, 2);
  assert.ok(d.ledger.some((l) => l.kind === 'REVERSAL'));
  assert.equal(BigInt((await a('GET', '/api/dashboard')).data.cash), cash0 + BigInt(E(50000)));
});

test('cannot delete an investor with history; archive refused while active', async (tc) => {
  await env(tc);
  const id = await newInvestor(a, 'وليد صبحي');
  await newDeposit(a, id, { startDate: '2025-01-01' });
  assert.equal((await a('POST', `/api/investors/${id}/archive`, { body: { reason: 'لم يعد نشطا' } })).data.error, 'HAS_ACTIVE_DEPOSITS');
  assert.throws(() => t.q.run('DELETE FROM investors WHERE id = ?', id), /APPEND_ONLY/);
});

test('optimistic concurrency on investor edits: no silent last-write-wins', async (tc) => {
  await env(tc);
  const id = await newInvestor(a, 'رامي فتحي');
  const v = (await detail(a, id)).investor.version;
  assert.equal((await a('PATCH', `/api/investors/${id}`, { body: { name: 'رامي فتحي علي', version: v } })).status, 200);
  const stale = await b('PATCH', `/api/investors/${id}`, { body: { name: 'رامي', version: v } });
  assert.equal(stale.data.error, 'STALE_VERSION');
});

test('withdrawal and rate change take effect at the cycle boundary; capital payout tracked', async (tc) => {
  await env(tc, '2025-03-01T09:00:00Z');
  const id = await newInvestor(a, 'عمر شريف');
  const dep = await newDeposit(a, id, { startDate: '2025-01-01', tasfyaMonths: 6 });
  const w = await a('POST', `/api/deposits/${dep}/changes`, { body: { type: 'WITHDRAW_PARTIAL', amount: E(30000), reason: 'طلب سحب جزئي' } });
  assert.equal(w.status, 200); assert.equal(w.data.effectiveDate, '2025-07-01');
  assert.equal((await a('POST', `/api/deposits/${dep}/changes`, { body: { type: 'RATE', ratePercent: '3.2', reason: 'اتفاق جديد' } })).status, 200);
  assert.equal((await a('POST', `/api/deposits/${dep}/changes`, { body: { type: 'WITHDRAW_PARTIAL', amount: E(70000), reason: 'سحب زائد' } })).data.error, 'WITHDRAW_AMOUNT_INVALID');
  // capital cannot be paid out before it is due
  assert.equal((await a('POST', '/api/payments', { body: { items: [{ kind: 'CAPITAL_OUT', depositId: dep, termChangeId: w.data.change.id, amount: E(30000) }], businessDate: '2025-03-01' } })).data.error, 'WITHDRAWAL_NOT_DUE');
  await jump('2025-07-02T09:00:00Z');
  const d = (await detail(a, id)).deposits[0];
  assert.equal(d.cycles[0].principal, E(100000));
  assert.equal(d.cycles[1].principal, E(70000));
  assert.equal(d.cycles[1].ratePpm, '32000');
  assert.equal(d.cycles[1].ordinaryMonthly, E(2240));
  assert.equal((await a('POST', '/api/payments', { body: { items: [{ kind: 'CAPITAL_OUT', depositId: dep, termChangeId: w.data.change.id, amount: E(30000) }], businessDate: '2025-07-02' } })).status, 200);
  assert.equal((await detail(a, id)).deposits[0].withdrawals[0].outstanding, '0');
});

// ------------------------------------------------------------------ integrity, tampering
test('append-only: direct UPDATE/DELETE on accounting tables is blocked by the database', async (tc) => {
  await env(tc);
  const id = await newInvestor(a, 'جدول ثابت');
  await newDeposit(a, id, { startDate: '2025-01-01' });
  assert.throws(() => t.q.run('UPDATE ledger SET amount = 1'), /APPEND_ONLY/);
  assert.throws(() => t.q.run('UPDATE deposits SET principal = 1'), /APPEND_ONLY/);
  assert.throws(() => t.q.run('UPDATE cycles SET principal = 1'), /APPEND_ONLY/);
  assert.throws(() => t.q.run('DELETE FROM ledger'), /APPEND_ONLY/);
  assert.throws(() => t.q.run('UPDATE audit_log SET action = ?', 'X'), /APPEND_ONLY/);
  assert.throws(() => t.q.run('DELETE FROM cycles'), /APPEND_ONLY/);
});
test('integrity endpoint is clean on normal operation', async (tc) => {
  await env(tc);
  const r = (await a('GET', '/api/integrity')).data;
  assert.equal(r.sqlite, 'ok');
  assert.equal(r.chain.ok, true, JSON.stringify(r.chain.problems));
  assert.equal(r.rows.ok, true, JSON.stringify(r.rows.problems));
});

// ------------------------------------------------------------------ backup & disaster recovery
test('backup: created, verified, restorable on a "new server"; corruption and old-over-new refused', async (tc) => {
  await env(tc);
  const inv0 = await newInvestor(a, 'قبل النسخة');
  await newDeposit(a, inv0, { startDate: '2025-01-01' });
  const r = await a('POST', '/api/backup', { body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.result.verified, true);
  const file = path.join(t.backupDir, r.data.result.file);
  assert.equal(verifyBackupFile(file, t.keys, t.backupDir).ok, true);
  // wrong key (attacker or lost recovery code) cannot read it
  const { deriveKeys } = await import('../server/crypto.js');
  assert.throws(() => verifyBackupFile(file, deriveKeys(Buffer.alloc(32, 7)), t.backupDir), /BACKUP_DECRYPT_FAILED/);
  // flipped byte -> refused
  const bad = path.join(t.dir, 'corrupt.tsfy');
  const buf = fs.readFileSync(file); buf[buf.length - 100] ^= 0xff; fs.writeFileSync(bad, buf);
  assert.throws(() => verifyBackupFile(bad, t.keys, t.backupDir), /BACKUP_DECRYPT_FAILED|BACKUP_HASH_MISMATCH/);
  // truncated -> refused
  const trunc = path.join(t.dir, 'trunc.tsfy'); fs.writeFileSync(trunc, buf.subarray(0, 200));
  assert.throws(() => verifyBackupFile(trunc, t.keys, t.backupDir));
  // both phones and the server lost: restore onto an empty machine
  const newDb = path.join(t.dir, 'new-server.db');
  await restoreBackup({ file, keys: t.keys, dbPath: newDb, dir: t.backupDir, schemaVersion: SCHEMA_VERSION });
  const db2 = openDb(newDb); migrate(db2);
  const q2 = makeQ(db2);
  assert.equal(q2.get('SELECT COUNT(*) AS n FROM ledger').n, t.q.get('SELECT COUNT(*) AS n FROM ledger').n);
  assert.equal(verifyAuditChain(q2, t.keys.audit).ok, true);
  // after more activity, restoring the OLD backup over the newer DB is refused
  const id = await newInvestor(a, 'بعد النسخة');
  await newDeposit(a, id, { startDate: '2025-01-01' });
  db2.close();
  t.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); // as when the server is stopped before a restore
  fs.copyFileSync(t.dbPath, path.join(t.dir, 'copy.db'));
  await assert.rejects(restoreBackup({ file, keys: t.keys, dbPath: path.join(t.dir, 'copy.db'), dir: t.backupDir, schemaVersion: SCHEMA_VERSION }), /BACKUP_OLDER_THAN_CURRENT/);
  assert.ok(listBackups(t.backupDir).length >= 1);
});
test('retention keeps 30 daily, 12 weekly, 24 monthly', async (tc) => {
  await env(tc);
  const now = new Date('2027-01-01T00:00:00Z');
  const backups = [];
  for (let i = 0; i < 900; i++) backups.push({ file: `f${i}`, at: new Date(+now - i * 864e5), reason: 'daily' });
  const keep = retentionKeep(backups, now);
  for (let i = 0; i < 30; i++) assert.ok(keep.has(`f${i}`));
  const months = new Set([...keep].map((f) => backups.find((b) => b.file === f).at.toISOString().slice(0, 7)));
  assert.ok(months.size >= 24);
  assert.ok(keep.size < 80);
});
test('tampering with the DB file behind the app is detected', async (tc) => {
  await env(tc);
  const id = await newInvestor(a, 'هدف التلاعب');
  await newDeposit(a, id, { startDate: '2025-01-01' });
  const good = await a('POST', '/api/backup', { body: {} });
  assert.equal(good.data.result.verified, true);
  t.q.run('DROP TRIGGER ledger_no_update');
  t.q.run("UPDATE ledger SET amount = amount * 10 WHERE kind = 'CAPITAL_IN'");
  const r = (await a('GET', '/api/integrity')).data;
  assert.equal(r.rows.ok, false);
  assert.ok(r.rows.problems.some((p) => p.problem === 'ROW_DIFFERS_FROM_AUDIT'));
  // a backup of tampered data fails verification: the good copies are not rotated away and the admins are warned
  const bad = await a('POST', '/api/backup', { body: {} });
  assert.match(String(bad.data.result?.error ?? bad.data.error), /BACKUP_VERIFY_FAILED/);
  assert.ok(fs.existsSync(path.join(t.backupDir, good.data.result.file)));
});
test('migrations: idempotent; DB newer than app refused', async (tc) => {
  await env(tc);
  const p = path.join(t.dir, 'mig.db');
  const d = openDb(p); migrate(d); assert.deepEqual(migrate(d), [SCHEMA_VERSION, SCHEMA_VERSION]);
  d.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  assert.throws(() => migrate(d), /newer than this app/);
  d.close();
});
