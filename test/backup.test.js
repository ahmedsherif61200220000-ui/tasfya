import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startTestServer, env, E } from './helpers.js';
import { openPglite } from '../server/driver-pglite.js';
import { migrate, SCHEMA_VERSION } from '../server/db.js';
import { openBackup } from '../server/backup.js';
import { deriveKeys } from '../server/crypto.js';

const profit = (depositId, installmentNo, amount, cycleNo = 1) => ({ kind: 'PROFIT', depositId, cycleNo, installmentNo, amount: E(amount) });
const err = (r, status, code) => { assert.equal(r.data?.error, code, `${r.status} ${JSON.stringify(r.data)}`); assert.equal(r.status, status); };
const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; };

// ------------------------------------------------------------------ integrity, tampering, backups
test('append-only: direct UPDATE/DELETE on accounting tables is blocked by the database', async () => {
  const e = await env();
  await e.deposit(await e.investor());
  for (const sql of ['UPDATE tasfya.ledger SET amount = 1', 'UPDATE tasfya.deposits SET principal = 1', 'DELETE FROM tasfya.ledger', 'TRUNCATE tasfya.ledger CASCADE',
    "UPDATE tasfya.audit_log SET action = 'X'", 'DELETE FROM tasfya.investors']) await assert.rejects(e.t.q.run(sql), /APPEND_ONLY/, sql);
});
test('backup: the nightly job gets an encrypted, verified file and confirms it; the state is shown to the admins', async () => {
  const e = await env();
  await e.deposit(await e.investor('قبل النسخة'));
  const nightly = (method, token, body) => e.t.request(method, '/api/backup/nightly', { headers: { 'x-backup-token': token }, body, idem: false });
  err(await nightly('GET', 'wrong'), 401, 'UNAUTHENTICATED');
  assert.equal(ok(await e.a('GET', '/api/dashboard')).backup.healthy, false);
  const r = await nightly('GET', e.t.keys.backupToken);
  const sha = crypto.createHash('sha256').update(r.file).digest('hex');
  assert.equal(r.headers.get('x-backup-sha256'), sha);
  err(await nightly('POST', e.t.keys.backupToken, { sha256: 'f'.repeat(64) }), 409, 'BACKUP_UNKNOWN');
  assert.equal(ok(await e.a('GET', '/api/dashboard')).backup.healthy, false, 'downloaded is not yet stored');
  ok(await nightly('POST', e.t.keys.backupToken, { sha256: sha }));
  assert.equal(ok(await e.a('GET', '/api/dashboard')).backup.healthy, true);
  e.t.advanceDays(2);
  assert.equal(ok(await e.a('GET', '/api/dashboard')).backup.healthy, false);
  // another key (attacker, or the wrong paper code), a flipped byte, a cut file
  assert.throws(() => openBackup(r.file, deriveKeys(Buffer.alloc(20, 7))), /BACKUP_OTHER_KEY/);
  const bad = Buffer.from(r.file); bad[bad.length - 100] ^= 0xff;
  assert.throws(() => openBackup(bad, e.t.keys), /BACKUP_DAMAGED/);
  assert.throws(() => openBackup(r.file.subarray(0, 400), e.t.keys));
});
test('disaster: everything lost -> restore on an empty project with the file and the paper code; never over existing data', async () => {
  const e = await env();
  const id = await e.investor('قبل النسخة', '0100');
  const dep = await e.deposit(id);
  await e.jump('2025-04-01T09:00:00Z');
  ok(await e.pay(e.a, profit(dep, 1, 1600), '2025-04-01'));
  ok(await e.a('POST', `/api/deposits/${dep}/withdraw`, { body: { type: 'PARTIAL', amount: E(1000), businessDate: '2025-04-01', reason: 'سحب' } }));
  const file = (await e.a('GET', '/api/backup/download')).file;
  const want = { detail: await e.detail(id), cash: await e.cash() };
  const driver = await openPglite();
  const n = await startTestServer({ start: '2025-04-03T09:00:00Z', master: e.t.master, driver });
  const restore = (o) => n.request('POST', '/api/restore', { body: { recoveryCode: n.recoveryCode, backup: file.toString('base64'), ...o }, idem: false });
  err(await restore({ recoveryCode: 'x' }), 401, 'RECOVERY_CODE_WRONG');
  err(await n.request('POST', '/api/auth/login', { body: { username: 'ahmed', password: 'x', totp: '1' }, idem: false }), 401, 'INVALID_CREDENTIALS');
  err(await restore({ backup: file.subarray(0, 900).toString('base64') }), 400, 'BACKUP_DAMAGED');
  ok(await restore());
  n.users.ahmed = e.t.users.ahmed; // same password and same authenticator as before the disaster
  const a = await n.login('ahmed');
  const got = ok(await a('GET', `/api/investors/${id}`));
  assert.deepEqual(got.deposits, want.detail.deposits); assert.deepEqual(got.ledger, want.detail.ledger);
  assert.equal(ok(await a('GET', '/api/dashboard')).cash, want.cash.toString());
  assert.equal(ok(await a('GET', '/api/integrity')).ok, true);
  err(await restore(), 409, 'RESTORE_NOT_EMPTY');
  await driver.close();
});
test('tampering behind the app is detected, and altered data never becomes a backup', async () => {
  const e = await env();
  await e.deposit(await e.investor('هدف التلاعب'));
  assert.deepEqual(ok(await e.a('GET', '/api/integrity')).problems, []);
  await e.t.q.exec("ALTER TABLE tasfya.ledger DISABLE TRIGGER USER; UPDATE tasfya.ledger SET amount = amount * 10 WHERE kind = 'CAPITAL_IN'");
  const r = ok(await e.a('GET', '/api/integrity'));
  assert.equal(r.ok, false); assert.equal(r.problems[0].problem, 'ROW_DIFFERS_FROM_AUDIT');
  err(await e.a('GET', '/api/backup/download'), 500, 'INTEGRITY_FAILED');
});
test('database: migrations are idempotent, a newer schema is refused, nothing is open to the public API roles', async () => {
  const { t } = await env();
  assert.deepEqual(await migrate(t.driver), [SCHEMA_VERSION, SCHEMA_VERSION]);
  assert.equal((await t.q.get("SELECT COUNT(*)::bigint AS n FROM pg_tables WHERE schemaname = 'tasfya' AND NOT rowsecurity")).n, 0n);
  await t.q.run("UPDATE tasfya.meta SET value = $1 WHERE key = 'schema_version'", String(SCHEMA_VERSION + 1));
  await assert.rejects(migrate(t.driver), /newer than this app/);
});
