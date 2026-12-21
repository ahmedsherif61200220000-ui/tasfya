// Red-team findings kept as regression tests. RT-01..RT-14 were found on the first server edition and re-created here
// for the Supabase edition; the ones about the old server's backup files (RT-15..RT-18) and the static file server no
// longer exist. RT-05, RT-06 and RT-09 are covered in api.test.js / api2.test.js. RT-2x are new for this edition.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, env, E } from './helpers.js';

const err = (r, status, code) => { assert.equal(r.data?.error, code, `${r.status} ${JSON.stringify(r.data)}`); assert.equal(r.status, status); };
const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; };
const profit = (depositId, installmentNo, amount) => ({ kind: 'PROFIT', depositId, cycleNo: 1, installmentNo, amount: E(amount) });
const loginTry = (t, username, password = 'wrong-password', headers = {}) => t.request('POST', '/api/auth/login', { body: { username, password, totp: '000000' }, headers, idem: false });

test('RT-01 a stranger hammering the login from one address does not lock the real admins out', async () => {
  const { t } = await env();
  const from = { 'x-forwarded-for': '203.0.113.9' };
  for (let i = 0; i < 30; i++) await loginTry(t, 'nobody' + (i % 7), 'x', from);
  for (let i = 0; i < 6; i++) await loginTry(t, 'ahmed', 'x', from);
  err(await loginTry(t, 'someone-else', 'x', from), 429, 'TOO_MANY_ATTEMPTS');
  await t.login('ahmed');
});
test('RT-02/03/04 the audit log never keeps what was typed as a user name; existing and unknown names behave the same', async () => {
  const { t } = await env();
  await loginTry(t, 'Sup3r-Secret-Pass!');
  const v = await t.login('viewer');
  assert.ok(!(await v('GET', '/api/audit')).raw.includes('3r-'));
  for (let i = 0; i < 5; i++) { await loginTry(t, 'ahmed'); await loginTry(t, 'ghost'); }
  assert.deepEqual([(await loginTry(t, 'ahmed')).raw, (await loginTry(t, 'ghost')).raw].map((x) => x.includes('TOO_MANY_ATTEMPTS')), [true, true]);
});
test('RT-07 a settlement payout cannot be dated before its Tasfya', async () => {
  const e = await env();
  const dep = await e.deposit(await e.investor(), { payout: 'annual' });
  await e.jump('2026-01-02T09:00:00Z');
  ok(await e.a('POST', `/api/deposits/${dep}/cycles/1/close`, { body: { workValue: E(150000), expectedSettlement: E(28800) } }));
  err(await e.pay(e.a, { kind: 'SETTLEMENT_PAYOUT', depositId: dep, cycleNo: 1, amount: E(1000) }, '2025-01-15'), 400, 'DATE_BEFORE_TASFYA');
});
test('RT-08 a Tasfya closed just after midnight in Cairo belongs to the Cairo day, not the UTC day', async () => {
  const e = await env();
  const dep = await e.deposit(await e.investor(), { payout: 'annual' });
  await e.jump('2025-12-31T22:30:00Z'); // 2026-01-01 00:30 in Cairo
  assert.equal(ok(await e.a('GET', '/api/me')).today, '2026-01-01');
  ok(await e.a('POST', `/api/deposits/${dep}/cycles/1/close`, { body: { workValue: E(100000), expectedSettlement: E(19200) } }));
  const count = async (q) => ok(await e.a('GET', '/api/reports/period?' + q)).closures.length;
  assert.deepEqual([await count('from=2026-01-01&to=2026-01-31'), await count('from=2025-12-01&to=2025-12-31')], [1, 0]);
});
test('RT-11/12 odd values and malformed requests are refused with a clear 4xx, never a crash', async () => {
  const e = await env();
  const id = await e.investor();
  const dep = await e.deposit(id);
  for (const workValue of ['', [], true, null, '0x10', 1.5, '1e5']) err(await e.a('POST', `/api/deposits/${dep}/cycles/1/preview`, { body: { workValue } }), 400, 'INVALID_WORK_VALUE');
  const dpost = (o) => e.a('POST', '/api/deposits', { body: { investorId: id, principal: E(10), ratePercent: '1.6', startDate: '2025-01-01', payout: 'monthly', tasfyaMonths: 12, ...o } });
  const p = (o) => e.a('POST', '/api/payments', { body: { items: [profit(dep, 1, 1)], businessDate: '2025-01-01', ...o } });
  const tries = {
    hexPrincipal: await dpost({ principal: '0x2540BE400' }), nullInvestor: await dpost({ investorId: null }), objInvestor: await dpost({ investorId: {} }), badDate: await dpost({ startDate: '2025-02-30' }), objDate: await dpost({ startDate: {} }), badPayout: await dpost({ payout: 'weekly' }), badMonths: await dpost({ tasfyaMonths: '7' }),
    nullBody: await e.a('POST', '/api/investors', { rawBody: 'null' }), notJson: await e.a('POST', '/api/investors', { rawBody: '{' }), array: await e.a('POST', '/api/investors', { rawBody: '[]' }),
    originNull: await e.a('POST', '/api/investors', { body: { name: 'X Y' }, headers: { origin: 'null' } }),
    badVersion: await e.a('PATCH', `/api/investors/${id}`, { body: { name: 'abc', version: 'x' } }), badPath: await e.t.request('GET', '/%E0%A4%A'), unknown: await e.a('GET', '/api/nothing'),
    objMethod: await p({ method: {} }), nullItem: await p({ items: [null] }), noItems: await p({ items: [] }), objDeposit: await p({ items: [{ ...profit(dep, 1, 1), depositId: {} }] }), objExpense: await p({ items: [{ kind: 'EXPENSE', expenseId: {}, period: '2025-01', amount: E(1) }] }), badKind: await p({ items: [{ ...profit(dep, 1, 1), kind: 'CAPITAL_OUT' }] }),
    proto: await e.a('PATCH', '/api/settings', { rawBody: '{"__proto__":"x","constructor":"1"}' }), badReport: await e.a('GET', '/api/reports/period?from=x&to=y'), badWithdraw: await e.a('POST', `/api/deposits/${dep}/withdraw`, { body: { type: 'ALL', businessDate: '2025-01-01', reason: 'x y' } }),
    nul: await e.a('POST', '/api/payments', { body: { items: [profit(dep, 1, 1)], businessDate: '2025-01-01', method: 'a\u0000b' } }), halfEmoji: await p({ method: '\ud83d' }), badLogin: await e.t.request('POST', '/api/auth/login', { body: { username: {}, password: [], totp: null, deviceLabel: 5 }, idem: false }),
    badBackup: await e.t.request('POST', '/api/auth/setup', { body: { recoveryCode: {} }, idem: false }),
  };
  for (const [k, r] of Object.entries(tries)) assert.ok(r.status >= 400 && r.status < 500, `${k}: ${r.status} ${r.raw}`);
});
test('RT-13 changing an investor, a user or a setting behind the app is detected', async () => {
  for (const sql of ["UPDATE tasfya.investors SET phone = 'e1.other'", "UPDATE tasfya.users SET role = 'admin' WHERE username = 'viewer'", "UPDATE tasfya.settings SET value = '20'", 'UPDATE tasfya.fixed_expenses SET amount = amount * 2']) {
    const e = await env();
    await e.investor('هدف', '01001234567');
    ok(await e.a('PATCH', '/api/settings', { body: { payoutDay: '3' } }));
    ok(await e.a('POST', '/api/expenses', { body: { name: 'صدقة', amount: E(10) } }));
    assert.deepEqual(ok(await e.a('GET', '/api/integrity')).problems, []);
    await e.t.q.run(sql);
    assert.equal(ok(await e.a('GET', '/api/integrity')).ok, false, sql);
  }
});
test('RT-14 erasing the newest payment together with its audit row is detected by the phone\'s memory and by the last backup', async () => {
  const e = await env('2025-03-05T09:00:00Z');
  const dep = await e.deposit(await e.investor());
  const p = ok(await e.pay(e.a, profit(dep, 1, 1600), '2025-03-05')).entries[0];
  const head = ok(await e.a('GET', '/api/me')).head; // what the phone remembers
  const exported = await e.t.request('GET', '/api/backup/nightly', { headers: { 'x-backup-token': e.t.keys.backupToken } });
  ok(await e.t.request('POST', '/api/backup/nightly', { headers: { 'x-backup-token': e.t.keys.backupToken }, body: { sha256: exported.headers.get('x-backup-sha256') } }));
  const check = async (q) => ok(await e.a('GET', '/api/integrity' + q)).ok;
  assert.equal(await check(`?seq=${head.seq}&hash=${head.hash}`), true);
  await e.t.q.exec(`ALTER TABLE tasfya.ledger DISABLE TRIGGER USER; ALTER TABLE tasfya.audit_log DISABLE TRIGGER USER;
    DELETE FROM tasfya.audit_log WHERE seq = ${head.seq}; DELETE FROM tasfya.ledger WHERE receipt_no = ${p.receipt_no}`);
  assert.equal(await check(''), false, 'the last stored backup knows the missing row');
  await e.t.q.run("DELETE FROM tasfya.meta WHERE key LIKE 'backup%'");
  assert.equal(await check(''), true, 'without a witness outside the database the cut cannot be seen');
  assert.equal(await check(`?seq=${head.seq}&hash=${head.hash}`), false, 'the phone knows');
});

// ------------------------------------------------------------------ this edition
test('RT-20 spoofed addresses: guessing one account is still limited when every request claims another address', async () => {
  const { t } = await env();
  const r = [];
  for (let i = 0; i < 14; i++) r.push((await loginTry(t, 'ahmed', 'guess-number-' + i, { 'x-forwarded-for': `10.0.0.${i}` })).status);
  assert.deepEqual([r.filter((s) => s === 401).length, r.at(-1)], [10, 429]);
});
test('RT-21 a burst of parallel guesses cannot pass the limit', async () => {
  const { t } = await env();
  const r = await Promise.all(Array.from({ length: 12 }, () => loginTry(t, 'ahmed')));
  assert.equal(r.filter((x) => x.status === 401).length, 5);
});
test('RT-22 a stranger cannot fill the audit log or use the set-up screens', async () => {
  const { t } = await env();
  const count = async () => Number((await t.q.get('SELECT COUNT(*)::bigint AS n FROM tasfya.audit_log')).n);
  await t.q.run("INSERT INTO tasfya.login_failures SELECT $1, $2 FROM generate_series(1, 300)", (await import('../server/crypto.js')).hmac(t.keys.limiter, 'all').slice(0, 32), t.now().toISOString());
  const before = await count();
  for (let i = 0; i < 5; i++) await loginTry(t, 'unknown' + i, 'x', { 'x-forwarded-for': `10.1.0.${i}` });
  assert.equal(await count(), before);
  err(await t.request('POST', '/api/restore', { body: { backup: 'AAAA' }, idem: false }), 401, 'RECOVERY_CODE_WRONG');
  err(await t.request('POST', '/api/auth/setup', { body: { mode: 'reset', username: 'ahmed' }, idem: false }), 401, 'RECOVERY_CODE_WRONG');
});
test('RT-23 wrong attempts on a new, empty project do not prevent restoring a backup later', async () => {
  const t = await startTestServer();
  await loginTry(t, 'ahmed');
  await t.request('POST', '/api/auth/setup', { body: { mode: 'create', recoveryCode: 'wrong' }, idem: false });
  assert.equal((await t.q.get('SELECT COUNT(*)::bigint AS n FROM tasfya.audit_log')).n, 0n);
});
test('RT-24 the names code and the recovery code cannot be swapped by mistake', async () => {
  const { secretToCode } = await import('../shared/codes.js');
  const t = await startTestServer();
  const names = await secretToCode(new Uint8Array(t.master), 'names');
  err(await t.request('POST', '/api/auth/setup', { body: { mode: 'create', recoveryCode: names, username: 'ahmed', displayName: 'أحمد', password: 'a long enough password' }, idem: false }), 401, 'RECOVERY_CODE_WRONG');
});
test('RT-25 internal errors tell the caller nothing, and the server log never contains request contents', async (tc) => {
  const e = await env();
  const logged = []; tc.mock.method(console, 'error', (...a) => logged.push(a.join(' ')));
  await e.t.q.exec('ALTER TABLE tasfya.investors RENAME TO investors2');
  const r = await e.a('POST', '/api/investors', { body: { name: 'اسم سري' } });
  assert.deepEqual([r.status, r.raw], [500, '{"error":"INTERNAL"}']);
  assert.ok(logged.length && !logged.join().includes('e1.') && !logged.join().includes(e.a.token));
});
