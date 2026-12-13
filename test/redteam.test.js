// Red-team reproductions. Every test here FAILS on the current code and documents one defect.
// Run: node --test test/redteam.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as sqlite from 'node:sqlite';
import { startTestServer, E } from './helpers.js';
import { createBackup, verifyBackupFile, restoreBackup, listBackups } from '../server/backup.js';
import { openDb, migrate, SCHEMA_VERSION } from '../server/db.js';

let t, a, b;
async function env(tc, start = '2025-01-01T09:00:00Z') {
  t = await startTestServer({ start });
  t.addUser('ahmed'); t.addUser('sara'); t.addUser('viewer', 'viewer');
  a = await t.login('ahmed', 'phone-A');
  b = await t.login('sara', 'phone-B');
  tc.after(() => t.close());
}
async function jump(iso) { t.setNow(iso); a = await t.login('ahmed', 'phone-A'); b = await t.login('sara', 'phone-B'); }
async function newInvestor(c, name = 'مستثمر تجربة', phone) {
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
const pay = (c, items, businessDate) => c('POST', '/api/payments', { body: { items, businessDate } });

// ============================================================ auth / session
test('RT-01 login limiter is per source IP and counts every attempt: 20 junk requests lock out the real admins', async (tc) => {
  await env(tc);
  // Behind the documented reverse proxy every client has the same remoteAddress (127.0.0.1); with TRUST_PROXY the
  // real client address comes from X-Forwarded-For. A stranger elsewhere sends many junk attempts:
  for (let i = 0; i < 40; i++) await t.request('POST', '/api/auth/login', { body: { username: 'nobody' + (i % 3), password: 'x', totp: '000000' }, headers: { 'x-forwarded-for': '203.0.113.9' }, idem: false });
  // ...and also hammers the real username with wrong passwords from the same place: that blocks only that place
  for (let i = 0; i < 6; i++) await t.request('POST', '/api/auth/login', { body: { username: 'ahmed', password: 'x'.repeat(12), totp: '000000' }, headers: { 'x-forwarded-for': '203.0.113.9' }, idem: false });
  const blocked = await t.request('POST', '/api/auth/login', { body: { username: 'nobody0', password: 'x', totp: '000000' }, headers: { 'x-forwarded-for': '203.0.113.9' }, idem: false });
  assert.equal(blocked.status, 429, 'the attacking address itself is throttled');
  let outcome = 'ok';
  try { await t.login('ahmed'); } catch (e) { outcome = e.message; }
  assert.equal(outcome, 'ok', 'an unauthenticated stranger blocked a legitimate login: ' + outcome);
});

test('RT-02 viewer cannot log out: logout is a "write" route, so the server session survives the client wipe', async (tc) => {
  await env(tc);
  const v = await t.login('viewer');
  const r = await v('POST', '/api/auth/logout', { body: {} });
  const still = (await v('GET', '/api/dashboard')).status;
  assert.equal(r.status, 200, `logout -> ${r.status} ${JSON.stringify(r.data)}; session still valid afterwards: ${still === 200}`);
});

test('RT-03 failed-login audit rows store whatever was typed as username (e.g. a password) forever, readable by viewer', async (tc) => {
  await env(tc);
  await t.request('POST', '/api/auth/login', { body: { username: 'Sup3r-Secret-Pass!', password: 'oops', totp: '000000' }, idem: false });
  const v = await t.login('viewer');
  const entries = (await v('GET', '/api/audit')).data.entries;
  assert.ok(!JSON.stringify(entries).includes('Sup3r-Secret-Pass!'), 'typed secret is in the immutable audit log and visible to the viewer');
});

test('RT-04 account lockout reveals which usernames exist (423 for real users, 401 for unknown)', async (tc) => {
  await env(tc);
  const bad = (username) => t.request('POST', '/api/auth/login', { body: { username, password: 'wrong-password', totp: '000000' }, idem: false });
  for (let i = 0; i < 5; i++) { await bad('ahmed'); await bad('ghost'); }
  const real = (await bad('ahmed')).status, fake = (await bad('ghost')).status;
  assert.equal(real, fake, `existing user -> ${real}, unknown user -> ${fake}`);
});

// ============================================================ idempotency
test('RT-05 idempotency key is not bound to the request body: a different payment with a reused key is silently dropped but reported as success', async (tc) => {
  await env(tc, '2025-03-05T09:00:00Z');
  const id = await newInvestor(a);
  const dep = await newDeposit(a, id);
  const key = 'rt-reused-key-00000001';
  const r1 = await a('POST', '/api/payments', { body: { items: [{ kind: 'PROFIT', depositId: dep, cycleNo: 1, installmentNo: 1, amount: E(1600) }], businessDate: '2025-03-05' }, idem: key });
  assert.equal(r1.status, 200);
  const r2 = await a('POST', '/api/payments', { body: { items: [{ kind: 'PROFIT', depositId: dep, cycleNo: 1, installmentNo: 2, amount: E(1600) }], businessDate: '2025-03-05' }, idem: key });
  const inst2 = (await detail(a, id)).deposits[0].cycles[0].installments[1];
  assert.ok(!(r2.status === 200 && inst2.paid === '0'),
    `second (different) payment returned ${r2.status} with receipt ${r2.data.entries?.[0]?.receipt_no} (installment ${r2.data.entries?.[0]?.installment_no}) but installment 2 paid = ${inst2.paid}`);
});

// ============================================================ accounting
test('RT-06 after a Tasfya correction (closure reversed) settlement payouts already made are ignored: investor shown as owed, and overpayment accepted', async (tc) => {
  await env(tc, '2025-01-01T09:00:00Z');
  const id = await newInvestor(a);
  const dep = await newDeposit(a, id, { payout: 'annual' });
  await jump('2026-01-02T09:00:00Z');
  assert.equal((await pay(a, [{ kind: 'PROFIT', depositId: dep, cycleNo: 1, installmentNo: 1, amount: E(11000) }], '2026-01-02')).status, 200);
  let cyc = (await detail(a, id)).deposits[0].cycles[0];
  assert.equal((await a('POST', `/api/cycles/${cyc.id}/close`, { body: { workValue: E(80000), expectedSettlement: E(4360) } })).status, 200);
  assert.equal((await pay(a, [{ kind: 'SETTLEMENT_PAYOUT', depositId: dep, cycleNo: 1, amount: E(4360) }], '2026-01-02')).status, 200);
  cyc = (await detail(a, id)).deposits[0].cycles[0];
  // Fix chosen: the closure cannot be reopened while its settlement money stands (it would be owed twice).
  const blocked = await a('POST', `/api/closures/${cyc.closure.id}/reverse`, { body: { reason: 'مراجعة قيمة العمل قبل الإغلاق' } });
  assert.equal(blocked.status, 409); assert.equal(blocked.data.error, 'SETTLEMENT_MOVEMENTS_EXIST');
  // Traced procedure: reverse the payout (cash comes back into the register), then reopen, then close again.
  const payout = (await detail(a, id)).ledger.find((e) => e.kind === 'SETTLEMENT_PAYOUT');
  assert.equal((await a('POST', `/api/ledger/${payout.id}/reverse`, { body: { reason: 'تصحيح التصفية' } })).status, 200);
  assert.equal((await a('POST', `/api/closures/${cyc.closure.id}/reverse`, { body: { reason: 'مراجعة قيمة العمل قبل الإغلاق' } })).status, 200);
  // Now only 11,000 profit counts as paid: 8,200 of the ordinary 19,200 is owed, and not one piaster more.
  const d = await detail(a, id);
  assert.equal(d.totals.owedToInvestor, E(8200));
  const over = await pay(a, [{ kind: 'PROFIT', depositId: dep, cycleNo: 1, installmentNo: 1, amount: E(8201) }], '2026-01-02');
  assert.equal(over.status, 409);
  const cash = BigInt((await a('GET', '/api/dashboard')).data.cash);
  assert.equal(cash, BigInt(E(100000 - 11000)), 'cash: capital in, profit out, payout reversed');
});

test('RT-07 a settlement payout can be back-dated to before the cycle even ended, rewriting an already reported period', async (tc) => {
  await env(tc, '2025-01-01T09:00:00Z');
  const id = await newInvestor(a);
  const dep = await newDeposit(a, id, { payout: 'annual' });
  await jump('2026-01-02T09:00:00Z');
  const cyc = (await detail(a, id)).deposits[0].cycles[0];
  assert.equal((await a('POST', `/api/cycles/${cyc.id}/close`, { body: { workValue: E(150000), expectedSettlement: E(28800) } })).status, 200);
  const before = (await a('GET', '/api/reports/period?from=2025-01-01&to=2025-01-31')).data.sums;
  const r = await pay(a, [{ kind: 'SETTLEMENT_PAYOUT', depositId: dep, cycleNo: 1, amount: E(1000) }], '2025-01-15');
  const after = (await a('GET', '/api/reports/period?from=2025-01-01&to=2025-01-31')).data.sums;
  assert.notEqual(r.status, 200, `payout dated 2025-01-15 for a Tasfya closed 2026-01-02 accepted; Jan-2025 report before=${JSON.stringify(before)} after=${JSON.stringify(after)}`);
});

test('RT-08 Tasfya closed just after midnight Cairo is reported in the previous (UTC) day/year', async (tc) => {
  await env(tc, '2025-01-01T09:00:00Z');
  const id = await newInvestor(a);
  await newDeposit(a, id, { payout: 'annual' });
  await jump('2025-12-31T22:30:00Z'); // 2026-01-01 00:30 in Cairo
  assert.equal((await a('GET', '/api/auth/me')).data.today, '2026-01-01');
  const cyc = (await detail(a, id)).deposits[0].cycles[0];
  assert.equal((await a('POST', `/api/cycles/${cyc.id}/close`, { body: { workValue: E(100000), expectedSettlement: E(19200) } })).status, 200);
  const jan = (await a('GET', '/api/reports/period?from=2026-01-01&to=2026-01-31')).data.closures;
  const dec = (await a('GET', '/api/reports/period?from=2025-12-01&to=2025-12-31')).data.closures;
  assert.equal(jan.length, 1, `closure on business day 2026-01-01 appears in Jan-2026: ${jan.length}, in Dec-2025: ${dec.length}`);
});

// ============================================================ input validation
test('RT-09 investor PATCH silently erases phone and notes when they are omitted', async (tc) => {
  await env(tc);
  const id = await newInvestor(a, 'رامي فتحي', '01001234567');
  const v = (await detail(a, id)).investor.version;
  assert.equal((await a('PATCH', `/api/investors/${id}`, { body: { name: 'رامي فتحي علي', version: v } })).status, 200);
  assert.equal((await detail(a, id)).investor.phone, '01001234567');
});

test('RT-10 unarchiving an investor skips the duplicate-phone check -> two active investors with the same phone', async (tc) => {
  await env(tc);
  const A = await newInvestor(a, 'Investor A', '01001234567');
  assert.equal((await a('POST', `/api/investors/${A}/archive`, { body: { reason: 'لم يعد نشطا' } })).status, 200);
  await newInvestor(a, 'Investor B', '01001234567');
  const r = await a('POST', `/api/investors/${A}/unarchive`, { body: { reason: 'عاد للتعامل' } });
  assert.equal(r.status, 409, 'unarchive accepted although another active investor has the same phone');
});

test('RT-11 server-side amount parsing uses raw BigInt(): "" / [] / true become 0/1 work value, hex principal accepted', async (tc) => {
  await env(tc);
  const id = await newInvestor(a);
  await newDeposit(a, id);
  const cyc = (await detail(a, id)).deposits[0].cycles[0];
  const got = {};
  for (const [k, wv] of Object.entries({ empty: '', array: [], bool: true })) {
    const r = await a('POST', `/api/cycles/${cyc.id}/preview`, { body: { workValue: wv } });
    got[k] = `${r.status}:${r.data.figures?.workValue}`;
  }
  const hex = await a('POST', '/api/deposits', { body: { investorId: id, principal: '0x2540BE400', ratePercent: '1.6', startDate: '2025-01-01', payout: 'monthly', tasfyaMonths: 12 } });
  got.hexPrincipal = `${hex.status}:${hex.data.deposit?.principal}`;
  assert.deepEqual(got, { empty: '400:undefined', array: '400:undefined', bool: '400:undefined', hexPrincipal: '400:undefined' });
});

test('RT-12 malformed requests crash into HTTP 500 instead of a 4xx', async (tc) => {
  await env(tc);
  const id = await newInvestor(a);
  const dep = await newDeposit(a, id);
  const got = {
    nullBody: (await a('POST', '/api/investors', { body: null })).status,
    originNull: (await a('POST', '/api/investors', { body: { name: 'X Y' }, headers: { origin: 'null' } })).status,
    badVersion: (await a('PATCH', `/api/investors/${id}`, { body: { name: 'abc', version: 'x' } })).status,
    badPercentPath: (await t.request('GET', '/%E0%A4%A')).status,
    objectMethod: (await a('POST', '/api/payments', { body: { items: [{ kind: 'PROFIT', depositId: dep, cycleNo: 1, installmentNo: 1, amount: E(1) }], businessDate: '2025-01-01', method: {} } })).status,
  };
  assert.ok(!Object.values(got).includes(500), JSON.stringify(got));
});

// ============================================================ audit / integrity
test('RT-13 integrity check ignores mutable tables: investor phone redirected and viewer promoted to admin go undetected', async (tc) => {
  await env(tc);
  const id = await newInvestor(a, 'هدف', '01001234567');
  t.q.run("UPDATE investors SET phone = '01999999999' WHERE id = ?", id); // no trigger protects investors from UPDATE
  t.q.run("UPDATE users SET role = 'admin' WHERE username = 'viewer'");
  const r = (await a('GET', '/api/integrity')).data;
  assert.equal(r.rows.ok, false, 'tampered investors/users rows reported as clean: ' + JSON.stringify(r.rows));
});

test('RT-14 audit chain has no anchored head: deleting the newest payment and its audit row passes every integrity check', async (tc) => {
  await env(tc, '2025-03-05T09:00:00Z');
  const id = await newInvestor(a);
  const dep = await newDeposit(a, id);
  const seqBefore = t.q.get("SELECT value FROM meta WHERE key = 'receipt_seq'").value;
  const p = await pay(a, [{ kind: 'PROFIT', depositId: dep, cycleNo: 1, installmentNo: 1, amount: E(1600) }], '2025-03-05');
  const entryId = p.data.entries[0].id;
  const cashWith = BigInt((await a('GET', '/api/dashboard')).data.cash);
  const auditRow = t.q.get("SELECT seq FROM audit_log WHERE entity_id = ? AND action = 'CREATE'", entryId);
  assert.equal(auditRow.seq, t.q.get('SELECT MAX(seq) AS m FROM audit_log').m, 'precondition: payment is the tail of the chain');
  // same attacker capability as the existing "tampering" test (drop a trigger)
  t.q.run('DROP TRIGGER ledger_no_delete'); t.q.run('DROP TRIGGER audit_log_no_delete');
  t.q.run('DELETE FROM audit_log WHERE seq = ?', auditRow.seq);
  t.q.run('DELETE FROM ledger WHERE id = ?', entryId);
  t.q.run("UPDATE meta SET value = ? WHERE key = 'receipt_seq'", seqBefore);
  t.q.run("UPDATE sqlite_sequence SET seq = (SELECT MAX(seq) FROM audit_log) WHERE name = 'audit_log'");
  const cashNow = BigInt((await a('GET', '/api/dashboard')).data.cash);
  const r = (await a('GET', '/api/integrity')).data;
  assert.ok(!(r.chain.ok && r.rows.ok), `payment erased (cash ${cashWith} -> ${cashNow}) and integrity reports chain.ok=${r.chain.ok}, rows.ok=${r.rows.ok}`);
});

// ============================================================ backup / restore
test('RT-15 a backup that FAILED verification is left in the backup folder and counted by listBackups / retention', async (tc) => {
  await env(tc);
  const id = await newInvestor(a);
  await newDeposit(a, id);
  assert.equal((await a('POST', '/api/backup', { body: {} })).data.result.verified, true);
  t.advanceDays(1);
  t.q.run('DROP TRIGGER ledger_no_update');
  t.q.run("UPDATE ledger SET amount = amount * 10 WHERE kind = 'CAPITAL_IN'");
  const bad = await a('POST', '/api/backup', { body: {} });
  assert.match(String(bad.data.result?.error), /BACKUP_VERIFY_FAILED/);
  const invalid = listBackups(t.backupDir).filter((f) => { try { return !verifyBackupFile(path.join(t.backupDir, f.file), t.keys, t.backupDir).ok; } catch { return true; } });
  assert.deepEqual(invalid.map((f) => f.file), [], 'unverified backup files kept alongside the good ones');
});

test('RT-16 every backup leaves SQLite side files (.snap-*/verify-* -shm/-wal) in the backup folder', async (tc) => {
  await env(tc);
  const id = await newInvestor(a);
  await newDeposit(a, id);
  assert.equal((await a('POST', '/api/backup', { body: {} })).data.result.verified, true);
  const leftovers = fs.readdirSync(t.backupDir).filter((f) => /^(\.snap-|verify-)/.test(f));
  assert.deepEqual(leftovers, []);
});

test('RT-17 restore accepts a backup from a NEWER schema and overwrites the DB with one this app refuses to open', async (tc) => {
  await env(tc);
  const id = await newInvestor(a);
  await newDeposit(a, id);
  const futurePath = path.join(t.dir, 'future.db');
  await sqlite.backup(t.db, futurePath);
  const fdb = openDb(futurePath);
  fdb.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  const res = await createBackup({ db: fdb, keys: t.keys, dir: t.backupDir, reason: 'future', schemaVersion: SCHEMA_VERSION + 1 });
  fdb.close();
  const target = path.join(t.dir, 'target.db');
  let restored = false;
  try { await restoreBackup({ file: path.join(t.backupDir, res.file), keys: t.keys, dbPath: target, dir: t.backupDir, schemaVersion: SCHEMA_VERSION }); restored = true; } catch {}
  let opens = true;
  if (restored) { const d = openDb(target); try { migrate(d); } catch { opens = false; } d.close(); }
  assert.equal(restored, false, `restore succeeded; app can open restored DB: ${opens}`);
});

test('RT-18 restore is impossible when the current DB is corrupt (the main disaster case), even with allowOlder', async (tc) => {
  await env(tc);
  const id = await newInvestor(a);
  await newDeposit(a, id);
  const r = await a('POST', '/api/backup', { body: {} });
  const file = path.join(t.backupDir, r.data.result.file);
  const broken = path.join(t.dir, 'broken.db');
  fs.writeFileSync(broken, Buffer.alloc(8192, 0x5a));
  let err = null;
  try { await restoreBackup({ file, keys: t.keys, dbPath: broken, dir: t.backupDir, allowOlder: true, schemaVersion: SCHEMA_VERSION }); } catch (e) { err = e.message; }
  assert.equal(err, null, 'restore refused: ' + err);
});
