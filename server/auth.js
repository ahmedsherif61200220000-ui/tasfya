// Accounts and sessions: password + authenticator code, one session token per phone, limits on wrong attempts.
// The paper RECOVERY code authorises creating an account and resetting a lost password; there is no other way in.
import { Buffer } from 'node:buffer';
import { randomId, randomToken, sha256, hmac, safeEqual, hashPassword, verifyPassword, burnPasswordTime, verifyTotp, newTotpSecret, totpUri, encrypt, decrypt, deriveKeys } from './crypto.js';
import { rowFingerprint } from './audit.js';
import { codeToSecret } from '../shared/codes.js';
import { AppError, fail } from './book.js';

const SESSION_IDLE_DAYS = 14, SESSION_MAX_DAYS = 60, WINDOW_MS = 15 * 60e3, MAX_ADMINS = 2, MAX_USERS = 6;
// Wrong attempts allowed in 15 minutes. "ip" is whatever address the platform reports (it can be spoofed), so the
// per-user limit is the one that protects an account; "all" only caps how much a stranger can make us write down.
const LIMITS = { pair: 5, user: 10, ip: 30, recovery: 10, all: 300 };

const USERNAME = /^[a-z0-9._-]{3,32}$/;
const publicUser = (u) => ({ id: u.id, username: u.username, displayName: u.display_name, role: u.role });
const windowStart = (ctx) => new Date(+ctx.now - WINDOW_MS).toISOString();
const limiterKey = (ctx, k) => hmac(ctx.keys.limiter, k).slice(0, 32); // neither names nor addresses are stored
async function failures(ctx, q, key) {
  return Number((await q.get('SELECT COUNT(*)::bigint AS n FROM tasfya.login_failures WHERE key = $1 AND at > $2', limiterKey(ctx, key), windowStart(ctx))).n);
}
async function addFailures(ctx, keys) {
  await ctx.q.run('DELETE FROM tasfya.login_failures WHERE at < $1', windowStart(ctx));
  for (const k of keys) await ctx.q.run('INSERT INTO tasfya.login_failures (key, at) VALUES ($1, $2)', limiterKey(ctx, k), ctx.nowIso);
}
async function overLimit(ctx, q, checks) {
  for (const [key, max] of checks) if (await failures(ctx, q, key) >= max) return true;
  return false;
}
/** Before the first account exists nothing is written to the audit log, so that a backup can still be restored. */
const anyUser = async (ctx) => (await ctx.q.get('SELECT EXISTS (SELECT 1 FROM tasfya.users) AS x')).x;
const fpOf = (ctx, u) => ({ _fp: rowFingerprint(ctx.keys.audit, 'users', u) });
const totpSecret = (ctx, u) => decrypt(ctx.keys.field, Buffer.from(u.totp_enc, 'base64'), 'totp:' + u.id).toString();
const sealTotp = (ctx, id, secret) => encrypt(ctx.keys.field, Buffer.from(secret), 'totp:' + id).toString('base64');

/**
 * Log in. The slow password check runs outside the transaction so it never blocks the other admin; everything it
 * relied on is then re-read inside the write transaction. `app` offers read(fn) and write(fn).
 */
export async function login(app, { username, password, totp, deviceLabel }, { ip, userAgent }) {
  const uname = typeof username === 'string' ? username.trim().toLowerCase().slice(0, 64) : '';
  const limits = [[`pair:${ip}|${uname}`, LIMITS.pair], [`user:${uname}`, LIMITS.user], [`ip:${ip}`, LIMITS.ip]];
  const first = await app.read(async (ctx) => ({
    blocked: await overLimit(ctx, ctx.q, limits), // same answer for existing and unknown user names
    u: await ctx.q.get('SELECT * FROM tasfya.users WHERE username = $1', uname),
  }));
  if (first.blocked) fail('TOO_MANY_ATTEMPTS', 429);
  let problem = null;
  if (!first.u || first.u.status !== 'active') { burnPasswordTime(String(password ?? '')); problem = first.u ? 'USER_DISABLED' : 'NO_USER'; }
  else if (!verifyPassword(String(password ?? ''), first.u.pw_hash)) problem = 'BAD_PASSWORD';
  const result = await app.write(async (ctx) => {
    // counted again under the writers' lock: a burst of parallel guesses cannot exceed the limit
    if (await overLimit(ctx, ctx.q, limits)) return { error: 'TOO_MANY_ATTEMPTS', status: 429 };
    const u = first.u && (await ctx.q.get('SELECT * FROM tasfya.users WHERE id = $1', first.u.id));
    if (!problem && (u.status !== 'active' || u.pw_hash !== first.u.pw_hash)) problem = 'CHANGED';
    const step = problem ? null : verifyTotp(totpSecret(ctx, u), String(totp ?? ''), Number(u.totp_last_step), +ctx.now);
    if (!problem && step === null) problem = 'BAD_TOTP';
    if (problem) {
      // unknown user names stop being recorded after a while: a stranger must not be able to fill the database
      if (u || await failures(ctx, ctx.q, 'all') < LIMITS.all) {
        await addFailures(ctx, [...limits.map(([k]) => k), 'all']);
        // what was typed as the user name is never stored: it could be a password typed into the wrong field
        if (await anyUser(ctx)) ctx.w.audit({ action: 'LOGIN_FAILED', entityType: 'users', entityId: u?.id ?? null, reason: `${problem} ip=${ip}` });
      }
      return { error: 'INVALID_CREDENTIALS', status: 401 };
    }
    await ctx.q.run('DELETE FROM tasfya.login_failures WHERE key = $1 OR key = $2', limiterKey(ctx, limits[0][0]), limiterKey(ctx, limits[1][0]));
    await ctx.q.run('UPDATE tasfya.users SET totp_last_step = $1 WHERE id = $2', BigInt(step), u.id);
    await ctx.q.run('DELETE FROM tasfya.idempotency WHERE created_at < $1', new Date(+ctx.now - 7 * 864e5).toISOString()); // retries happen within minutes
    const token = randomToken();
    const s = ctx.w.insert('sessions', { id: randomId(), user_id: u.id, token_hash: sha256(token), device_label: (String(deviceLabel ?? '').trim() || 'جهاز').slice(0, 60), user_agent: userAgent, ip,
      created_at: ctx.nowIso, last_seen_at: ctx.nowIso, expires_at: new Date(+ctx.now + SESSION_MAX_DAYS * 864e5).toISOString() }, { audited: false });
    ctx.w.audit({ userId: u.id, sessionId: s.id, device: s.device_label, action: 'LOGIN', entityType: 'sessions', entityId: s.id, reason: `ip=${ip}` });
    return { token, user: publicUser(u) };
  });
  if (result.error) throw new AppError(result.error, result.status);
  return result;
}

export async function readSession(driver, token, now) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const s = await driver.get('SELECT s.*, u.username, u.display_name, u.role, u.status AS user_status FROM tasfya.sessions s JOIN tasfya.users u ON u.id = s.user_id WHERE s.token_hash = $1', sha256(token));
  if (!s || s.revoked_at || s.user_status !== 'active' || new Date(s.expires_at) <= now) return null;
  const idle = now - new Date(s.last_seen_at);
  if (idle > SESSION_IDLE_DAYS * 864e5) return null;
  if (idle > 5 * 60e3) await driver.run('UPDATE tasfya.sessions SET last_seen_at = $1 WHERE id = $2', now.toISOString(), s.id);
  return { session: s, user: { id: s.user_id, username: s.username, displayName: s.display_name, role: s.role } };
}
const revokeAll = (ctx, userId, by, except = '') => ctx.q.run('UPDATE tasfya.sessions SET revoked_at = $1, revoked_by = $2 WHERE user_id = $3 AND id <> $4 AND revoked_at IS NULL', ctx.nowIso, by, userId, except);

export async function logout(ctx) {
  await ctx.q.run('UPDATE tasfya.sessions SET revoked_at = $1, revoked_by = $2 WHERE id = $3', ctx.nowIso, ctx.user.id, ctx.session.id);
  ctx.w.audit({ action: 'LOGOUT', entityType: 'sessions', entityId: ctx.session.id });
}
export async function revokeSession(ctx, id) {
  const r = await ctx.q.run('UPDATE tasfya.sessions SET revoked_at = $1, revoked_by = $2 WHERE id = $3 AND revoked_at IS NULL', ctx.nowIso, ctx.user.id, id);
  if (!r.changes) fail('NOT_FOUND', 404);
  ctx.w.audit({ action: 'SESSION_REVOKE', entityType: 'sessions', entityId: id });
}
/** An admin sees every device; a viewer only its own. */
export async function listSessions(ctx) {
  return (await ctx.q.all('SELECT s.id, s.user_id, s.device_label, s.created_at, s.last_seen_at, s.expires_at, s.revoked_at, u.display_name FROM tasfya.sessions s JOIN tasfya.users u ON u.id = s.user_id ORDER BY s.last_seen_at DESC LIMIT 100'))
    .filter((s) => ctx.user.role === 'admin' || s.user_id === ctx.user.id).map((s) => ({ ...s, current: s.id === ctx.session.id }));
}

const newHash = (password) => { try { return hashPassword(password); } catch { return fail('PASSWORD_POLICY'); } };
/** Returns an {error} object instead of throwing, so that the failure is still recorded by the transaction. */
export async function changePassword(ctx, { currentPassword, newPassword, totp }) {
  const u = await ctx.q.get('SELECT * FROM tasfya.users WHERE id = $1', ctx.user.id);
  const key = `pw:${u.id}`;
  if (await failures(ctx, ctx.q, key) >= 5) return { error: 'TOO_MANY_ATTEMPTS', status: 429 };
  const ok = verifyPassword(String(currentPassword ?? ''), u.pw_hash);
  const step = ok ? verifyTotp(totpSecret(ctx, u), String(totp ?? ''), Number(u.totp_last_step), +ctx.now) : null;
  if (step === null) { await addFailures(ctx, [key]); return { error: 'INVALID_CREDENTIALS', status: 401 }; }
  const after = { ...u, pw_hash: newHash(newPassword) };
  await ctx.q.run('UPDATE tasfya.users SET pw_hash = $1, totp_last_step = $2 WHERE id = $3', after.pw_hash, BigInt(step), u.id);
  await revokeAll(ctx, u.id, u.id, ctx.session.id);
  ctx.w.audit({ action: 'PASSWORD_CHANGE', entityType: 'users', entityId: u.id, after: fpOf(ctx, after) });
  return { ok: true };
}

/** Is this the paper recovery code of this installation? Wrong codes are limited and recorded. */
async function recoveryOk(ctx, code) {
  if (await failures(ctx, ctx.q, 'recovery') >= LIMITS.recovery) return { error: 'TOO_MANY_ATTEMPTS', status: 429 };
  let proof = '';
  try { proof = deriveKeys(await codeToSecret(code, 'recovery')).recovery; } catch { /* mistyped */ }
  if (safeEqual(proof, ctx.keys.recovery)) return null;
  await addFailures(ctx, ['recovery']);
  if (await anyUser(ctx)) ctx.w.audit({ action: 'RECOVERY_CODE_WRONG', entityType: 'users' });
  return { error: 'RECOVERY_CODE_WRONG', status: 401 };
}
export const checkRecovery = recoveryOk;

/** mode 'create': new account; mode 'reset': lost password or lost authenticator (all its phones are logged out). */
export async function setupAccount(ctx, { mode, recoveryCode, username, displayName, role, password }) {
  const bad = await recoveryOk(ctx, recoveryCode);
  if (bad) return bad;
  const uname = String(username ?? '').trim().toLowerCase();
  if (!USERNAME.test(uname)) fail('INVALID_USERNAME');
  const existing = await ctx.q.get('SELECT * FROM tasfya.users WHERE username = $1', uname);
  const secret = newTotpSecret();
  let u;
  if (mode === 'create') {
    if (existing) fail('USER_EXISTS', 409);
    if (!['admin', 'viewer'].includes(role ?? 'admin')) fail('INVALID_ROLE');
    const n = await ctx.q.get("SELECT COUNT(*)::bigint AS users, COUNT(*) FILTER (WHERE role = 'admin')::bigint AS admins FROM tasfya.users");
    if (n.users >= MAX_USERS || ((role ?? 'admin') === 'admin' && n.admins >= MAX_ADMINS)) fail('TOO_MANY_USERS', 409);
    const name = String(displayName ?? '').trim();
    if (name.length < 2 || name.length > 60) fail('INVALID_NAME');
    const id = randomId();
    u = ctx.w.insert('users', { id, username: uname, display_name: name, role: role ?? 'admin', pw_hash: newHash(password), totp_enc: sealTotp(ctx, id, secret), totp_last_step: -1n, status: 'active', created_at: ctx.nowIso }, { audited: false });
    ctx.w.audit({ userId: id, action: 'USER_CREATE', entityType: 'users', entityId: id, after: { username: uname, role: u.role, ...fpOf(ctx, u) } });
  } else if (mode === 'reset') {
    if (!existing) fail('USER_NOT_FOUND', 404); // the recovery code was right: no need to hide who exists
    u = { ...existing, pw_hash: newHash(password), totp_enc: sealTotp(ctx, existing.id, secret), totp_last_step: -1n, status: 'active' };
    await ctx.q.run("UPDATE tasfya.users SET pw_hash = $1, totp_enc = $2, totp_last_step = -1, status = 'active' WHERE id = $3", u.pw_hash, u.totp_enc, u.id);
    await revokeAll(ctx, u.id, 'recovery');
    ctx.w.audit({ userId: u.id, action: 'ACCOUNT_RECOVERY', entityType: 'users', entityId: u.id, after: fpOf(ctx, u) });
  } else fail('INVALID_MODE');
  return { username: uname, totpKey: secret, totpUri: totpUri(secret, uname) }; // shown once, never stored readable
}
