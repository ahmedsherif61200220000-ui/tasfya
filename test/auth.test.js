import { test } from 'node:test';
import assert from 'node:assert/strict';
import { env, E, ORIGIN } from './helpers.js';
import { openBackup } from '../server/backup.js';
import { verifyAuditChain, verifyRowsAgainstAudit } from '../server/audit.js';

const err = (r, status, code) => { assert.equal(r.data?.error, code, `${r.status} ${JSON.stringify(r.data)}`); assert.equal(r.status, status); };
const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; };

// ------------------------------------------------------------------ accounts and sessions
test('auth: wrong password / wrong TOTP / unknown user all give the same error; blocked after 5', async () => {
  const { t } = await env();
  await t.addUser('locky', 'viewer');
  const bad = (body) => t.request('POST', '/api/auth/login', { body, idem: false });
  err(await bad({ username: 'nobody', password: 'x', totp: '000000' }), 401, 'INVALID_CREDENTIALS');
  err(await bad({ username: 'locky', password: 'correct horse battery', totp: '000000' }), 401, 'INVALID_CREDENTIALS');
  for (let i = 0; i < 4; i++) err(await bad({ username: 'locky', password: 'wrong-password', totp: '000000' }), 401, 'INVALID_CREDENTIALS');
  err(await bad({ username: 'locky', password: 'correct horse battery', totp: t.totp('locky') }), 429, 'TOO_MANY_ATTEMPTS'); // even with the right credentials
  t.setNow('2025-01-01T09:30:00Z');
  await t.login('locky'); // free again after 15 minutes
});
test('auth: no session -> 401; viewer reads but cannot write; a session token is needed as it was issued', async () => {
  const { t, a } = await env();
  err(await t.request('GET', '/api/dashboard'), 401, 'UNAUTHENTICATED');
  for (const x of ['', 'x', a.token.slice(1), a.token + 'A', 'A'.repeat(43)]) err(await t.request('GET', '/api/dashboard', { headers: { 'x-session': x } }), 401, 'UNAUTHENTICATED');
  const v = await t.login('viewer');
  ok(await v('GET', '/api/dashboard'));
  err(await v('POST', '/api/investors', { body: { name: 'X Y' } }), 403, 'FORBIDDEN');
  err(await v('GET', '/api/backup/download'), 403, 'FORBIDDEN');
  ok(await v('POST', '/api/auth/logout'));
  err(await v('GET', '/api/dashboard'), 401, 'UNAUTHENTICATED');
});
test('auth: TOTP code cannot be replayed; sessions end after 14 idle days', async () => {
  const { t, a } = await env();
  await t.addUser('replay', 'viewer');
  const body = { username: 'replay', password: 'correct horse battery', totp: t.totp('replay') };
  ok(await t.request('POST', '/api/auth/login', { body, idem: false }));
  err(await t.request('POST', '/api/auth/login', { body, idem: false }), 401, 'INVALID_CREDENTIALS');
  t.advanceDays(13); ok(await a('GET', '/api/me'));
  t.advanceDays(13); ok(await a('GET', '/api/me'));
  t.advanceDays(15); err(await a('GET', '/api/me'), 401, 'UNAUTHENTICATED');
});
test('accounts: only the recovery code creates or resets one; at most two admins; a reset logs every phone out', async () => {
  const { t, a } = await env();
  const setup = (o) => t.request('POST', '/api/auth/setup', { body: { mode: 'create', recoveryCode: t.recoveryCode, username: 'omar', displayName: 'عمر', role: 'admin', password: 'a long enough password', ...o }, idem: false });
  err(await setup({ recoveryCode: 'AAAA-'.repeat(9) }), 401, 'RECOVERY_CODE_WRONG');
  err(await setup({}), 409, 'TOO_MANY_USERS');
  err(await setup({ role: 'viewer', password: 'short' }), 400, 'PASSWORD_POLICY');
  err(await setup({ username: 'ahmed', role: 'viewer' }), 409, 'USER_EXISTS');
  const r = ok(await setup({ mode: 'reset', username: 'ahmed', password: 'another long password' }));
  assert.match(r.totpKey, /^[A-Z2-7]{32}$/);
  err(await a('GET', '/api/me'), 401, 'UNAUTHENTICATED');
  t.users.ahmed = { secret: r.totpKey, password: 'another long password' };
  ok(await (await t.login('ahmed'))('GET', '/api/me'));
  for (let i = 0; i < 9; i++) await setup({ recoveryCode: 'x' });
  err(await setup({ mode: 'reset', username: 'ahmed' }), 429, 'TOO_MANY_ATTEMPTS'); // guessing is limited
  assert.ok(!(await t.q.all('SELECT * FROM tasfya.audit_log')).some((e) => JSON.stringify(e, (_, v) => (typeof v === 'bigint' ? String(v) : v)).includes(r.totpKey)));
});
test('password change needs the old password and a fresh code, and logs the other phones out', async () => {
  const { t, a } = await env();
  const other = await t.login('ahmed', 'tablet');
  t.tick();
  err(await a('POST', '/api/auth/password', { body: { currentPassword: 'no', newPassword: 'brand new password', totp: t.totp('ahmed') } }), 401, 'INVALID_CREDENTIALS');
  ok(await a('POST', '/api/auth/password', { body: { currentPassword: 'correct horse battery', newPassword: 'brand new password', totp: t.totp('ahmed') } }));
  ok(await a('GET', '/api/me'));
  err(await other('GET', '/api/me'), 401, 'UNAUTHENTICATED');
});
test('security: JSON only, known origin only, idempotency key required, safe headers', async () => {
  const { t, a } = await env();
  err(await a('POST', '/api/investors', { body: { name: 'Test' }, headers: { 'content-type': 'text/plain' } }), 415, 'JSON_REQUIRED');
  err(await a('POST', '/api/investors', { body: { name: 'Test' }, headers: { origin: 'https://evil.example' } }), 403, 'BAD_ORIGIN');
  err(await a('POST', '/api/investors', { body: { name: 'Test' }, idem: false }), 400, 'IDEMPOTENCY_KEY_REQUIRED');
  const r = await a('GET', '/api/dashboard', { headers: { origin: ORIGIN } });
  assert.equal(r.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
  const pre = async (origin) => (await t.app(new Request('http://api.test/api/me', { method: 'OPTIONS', headers: { origin } }))).headers.get('access-control-allow-origin');
  assert.equal(await pre(ORIGIN), ORIGIN);
  assert.equal(await pre('https://evil.example'), null);
});
test('security: session revocation (lost phone) takes effect immediately', async () => {
  const { t, a } = await env();
  const lost = await t.login('sara', 'lost-phone');
  ok(await lost('GET', '/api/dashboard'));
  const s = ok(await a('GET', '/api/sessions')).sessions.find((x) => x.device_label === 'lost-phone');
  ok(await a('POST', `/api/sessions/${s.id}/revoke`));
  err(await lost('GET', '/api/dashboard'), 401, 'UNAUTHENTICATED');
});

// ------------------------------------------------------------------ encrypted names
test('privacy: names, phones, notes and reasons never reach the server readable; plain text is refused', async () => {
  const e = await env();
  const id = await e.investor('اسم سري جدا', '01001234567');
  const dep = await e.deposit(id, { note: 'ملاحظة سرية' });
  ok(await e.a('POST', `/api/deposits/${dep}/cancel`, { body: { reason: 'سبب سري' } }));
  assert.equal((await e.detail(id)).investor.name, 'اسم سري جدا'); // readable on the phone
  err(await e.a('POST', '/api/investors', { body: { name: 'اسم غير مشفر' }, plain: true }), 400, 'INVALID_NAME');
  err(await e.a('POST', '/api/cash', { body: { kind: 'CASH_IN', amount: E(1), businessDate: '2025-01-01', note: 'نص' }, plain: true }), 400, 'NOT_ENCRYPTED');
  const b = await e.a('GET', '/api/backup/download');
  const dump = JSON.stringify(openBackup(b.file, e.t.keys).tables);
  for (const s of ['سري', 'سرية', '01001234567']) assert.ok(!dump.includes(s), s);
  const raw = (await e.a('GET', `/api/investors/${id}`)).raw;
  assert.ok(raw.includes('e1.') && !raw.includes('سري'));
});
test('names check: stored once, never replaced', async () => {
  const { a } = await env();
  ok(await a('POST', '/api/names-check', { body: { check: 'e1.' + 'A'.repeat(90) } }));
  err(await a('POST', '/api/names-check', { body: { check: 'e1.' + 'B'.repeat(90) } }), 409, 'NAMES_KEY_EXISTS');
});
test('names code lost: a new one needs the paper recovery code, and every other phone must log in again', async () => {
  const { t, a, b } = await env();
  ok(await a('POST', '/api/names-check', { body: { check: 'e1.' + 'A'.repeat(90) } }));
  const other = await t.login('ahmed', 'tablet');
  const reset = (who, recoveryCode, check = 'e1.' + 'C'.repeat(90)) => who('POST', '/api/names-check/reset', { body: { recoveryCode, check } });
  err(await reset(a, 'AAAA-'.repeat(9)), 401, 'RECOVERY_CODE_WRONG');
  err(await reset(a, t.recoveryCode, 'plain text'), 400, 'NOT_ENCRYPTED');
  ok(await a('GET', '/api/me'), 'nothing changed yet');
  const r = ok(await reset(a, t.recoveryCode)); assert.equal(typeof r.investors, 'number');
  ok(await a('GET', '/api/me'), 'this phone goes on');
  assert.equal((await t.q.get("SELECT value FROM tasfya.settings WHERE key = 'namesCheck'")).value, 'e1.' + 'C'.repeat(90), 'with the new check');
  for (const gone of [b, other]) err(await gone('GET', '/api/me'), 401, 'UNAUTHENTICATED');
  const log = await t.q.all("SELECT action FROM tasfya.audit_log WHERE action = 'NAMES_KEY_RESET'"); assert.equal(log.length, 1);
  assert.ok((await verifyAuditChain(t.q, t.keys.audit)).ok && (await verifyRowsAgainstAudit(t.q, t.keys.audit)).ok, 'backups still pass their checks');
});
