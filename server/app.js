// HTTP API + static PWA. node:http only. createApp() is used by server/index.js and by the tests.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { q as makeQ, tx } from './db.js';
import { randomId, randomToken, sha256, verifyPassword, burnPasswordTime, verifyTotp, decrypt, hashPassword } from './crypto.js';
import { verifyAuditChain, verifyRowsAgainstAudit, appendAudit, canonical, currentFingerprint, chainHead, checkAnchor } from './audit.js';
import * as D from './domain.js';
import { todayIn } from '../shared/dates.js';
import { parseRate } from '../shared/money.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIC_ROOTS = { '/shared/': path.join(ROOT, 'shared'), '/': path.join(ROOT, 'public') };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };
const SESSION_IDLE_DAYS = 14, SESSION_MAX_DAYS = 60, MAX_BODY = 256 * 1024, MAX_IMPORT_BODY = 1024 * 1024; // import: up to 500 rows of Arabic text

const json = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x));

export function createApp({ db, keys, clock = () => new Date(), tz = 'Africa/Cairo', secureCookies = false, trustProxy = false, anchor = null, onEvent = () => {}, backupStatus = () => null, runBackup = null }) {
  const q = makeQ(db);
  const cookieName = secureCookies ? '__Host-sid' : 'sid';
  // Failed login attempts, in memory, keyed the same way whether the username exists or not (no enumeration).
  // Only failures count, so a stranger's junk requests cannot use up the budget of a legitimate admin.
  const failures = new Map();
  const WINDOW = 15 * 60e3;
  const LIMITS = { pair: 5, user: 10, ip: 30 }; // per (ip+username), per username from all IPs, per IP over all usernames
  const recent = (k, now) => (failures.get(k) ?? []).filter((t) => now - t < WINDOW);
  const addFailure = (list, now) => { for (const k of list) failures.set(k, [...recent(k, now), +now]); };
  const pwFailures = new Map(); // password-change attempts per user (protects the TOTP check there)

  const clientIp = (req) => {
    if (trustProxy) { const xff = String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean).at(-1); if (xff) return xff.slice(0, 64); }
    return req.socket.remoteAddress ?? '?';
  };
  const ctxBase = () => { const now = clock(); return { db, q, keys, tz, nowIso: now.toISOString(), now, today: todayIn(tz, now), afterCommit: [] }; };
  let lastAnchored = null;
  function updateAnchor() {
    if (!anchor) return;
    const h = chainHead(q);
    if (h.hash === lastAnchored) return;
    // The anchor only moves forward along the same chain. If the anchored row is gone or changed, the file is
    // left as it is: it is the evidence the integrity check reports.
    if (!checkAnchor(q, anchor.read()).ok) return;
    anchor.write(h); lastAnchored = h.hash;
  }

  // ------------------------------------------------------------ session handling
  function readSession(req) {
    const m = /(?:^|;\s*)(?:__Host-sid|sid)=([A-Za-z0-9_-]{20,100})/.exec(req.headers.cookie ?? '');
    if (!m) return null;
    const s = q.get('SELECT s.*, u.username, u.display_name, u.role, u.status AS user_status FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?', sha256(m[1]));
    if (!s || s.revoked_at || s.user_status !== 'active') return null;
    // The cookie alone is not enough: the app must also present the per-session proof it keeps encrypted under the local PIN.
    const proof = req.headers['x-session-proof'];
    if (typeof proof !== 'string' || !/^[A-Za-z0-9_-]{20,100}$/.test(proof) || sha256(proof) !== s.proof_hash) return null;
    const now = clock();
    if (new Date(s.expires_at) <= now) return null;
    if (now - new Date(s.last_seen_at) > SESSION_IDLE_DAYS * 864e5) return null;
    if (now - new Date(s.last_seen_at) > 5 * 60e3) q.run('UPDATE sessions SET last_seen_at = ? WHERE id = ?', now.toISOString(), s.id);
    return { session: s, user: { id: s.user_id, username: s.username, displayName: s.display_name, role: s.role } };
  }
  const sessionCookie = (token, maxAge) => `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secureCookies ? '; Secure' : ''}`;

  function login(ctx, body, req) {
    const ip = clientIp(req);
    const { username, password, totp, deviceLabel } = body ?? {};
    const uname = typeof username === 'string' ? username.trim().toLowerCase().slice(0, 64) : '';
    const fkeys = [`pair:${ip}|${uname}`, `user:${uname}`, `ip:${ip}`];
    if (recent(fkeys[0], ctx.now).length >= LIMITS.pair || recent(fkeys[1], ctx.now).length >= LIMITS.user || recent(fkeys[2], ctx.now).length >= LIMITS.ip) {
      throw new D.AppError('TOO_MANY_ATTEMPTS', 429); // same answer for existing and unknown usernames
    }
    const u = uname ? q.get('SELECT * FROM users WHERE username = ?', uname) : null;
    const failLogin = (code) => {
      addFailure(fkeys, ctx.now);
      // what was typed as the username is never stored: it could be a password typed into the wrong field
      appendAudit(q, keys.audit, { at: ctx.nowIso, action: 'LOGIN_FAILED', entityType: 'users', entityId: u?.id ?? null, reason: `${code} ip=${ip}` });
      throw new D.AppError('INVALID_CREDENTIALS', 401);
    };
    if (!u || u.status !== 'active') { burnPasswordTime(String(password ?? '')); return failLogin(u ? 'USER_DISABLED' : 'NO_USER'); }
    if (!verifyPassword(String(password ?? ''), u.pw_hash)) return failLogin('BAD_PASSWORD');
    if (!u.totp_enc) throw new D.AppError('TOTP_NOT_SET', 403);
    const secret = decrypt(keys.field, Buffer.from(u.totp_enc, 'base64'), 'totp:' + u.id).toString();
    const step = verifyTotp(secret, String(totp ?? ''), Number(u.totp_last_step), +ctx.now);
    if (step === null) return failLogin('BAD_TOTP');
    for (const k of fkeys.slice(0, 2)) failures.delete(k);
    q.run('UPDATE users SET failed_count = 0, locked_until = NULL, totp_last_step = ? WHERE id = ?', step, u.id);
    const token = randomToken();
    const proof = randomToken();
    const s = { id: randomId(), user_id: u.id, token_hash: sha256(token), proof_hash: sha256(proof), device_label: String(deviceLabel ?? 'جهاز').slice(0, 60), user_agent: String(req.headers['user-agent'] ?? '').slice(0, 200), ip, created_at: ctx.nowIso, last_seen_at: ctx.nowIso, expires_at: new Date(+ctx.now + SESSION_MAX_DAYS * 864e5).toISOString() };
    q.run('INSERT INTO sessions (id, user_id, token_hash, proof_hash, device_label, user_agent, ip, created_at, last_seen_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)', s.id, s.user_id, s.token_hash, s.proof_hash, s.device_label, s.user_agent, s.ip, s.created_at, s.last_seen_at, s.expires_at);
    appendAudit(q, keys.audit, { at: ctx.nowIso, userId: u.id, sessionId: s.id, device: s.device_label, action: 'LOGIN', entityType: 'sessions', entityId: s.id, reason: `ip=${ip}` });
    return { cookie: sessionCookie(token, SESSION_MAX_DAYS * 86400), body: { proof, user: { id: u.id, username: u.username, displayName: u.display_name, role: u.role } } };
  }

  // ------------------------------------------------------------ routes
  const big = (v) => D.strictInt(v);
  const rate = (p) => { try { return parseRate(String(p)); } catch (e) { throw new D.AppError(e.code ?? 'INVALID_RATE'); } };
  const W = { write: true }, R = {}, ANY = { write: true, anyRole: true }; // ANY: own-account actions, allowed for every role
  const routes = [
    ['GET', /^\/api\/auth\/me$/, R, (c) => ({ user: c.user, session: { id: c.session.id, device: c.session.device_label }, today: c.today })],
    ['POST', /^\/api\/auth\/logout$/, ANY, (c) => { q.run('UPDATE sessions SET revoked_at = ?, revoked_by = ? WHERE id = ?', c.nowIso, c.user.id, c.session.id); D.audit(c, { action: 'LOGOUT', entityType: 'sessions', entityId: c.session.id }); c.setCookie = sessionCookie('x', 0); return { ok: true }; }],
    ['POST', /^\/api\/auth\/password$/, ANY, (c, b) => {
      const u = q.get('SELECT * FROM users WHERE id = ?', c.user.id);
      const tries = (pwFailures.get(u.id) ?? []).filter((x) => c.now - x < WINDOW);
      if (tries.length >= 5) throw new D.AppError('TOO_MANY_ATTEMPTS', 429);
      const bad = () => { pwFailures.set(u.id, [...tries, +c.now]); throw new D.AppError('INVALID_CREDENTIALS', 401); };
      if (!verifyPassword(String(b.currentPassword ?? ''), u.pw_hash)) bad();
      const secret = decrypt(keys.field, Buffer.from(u.totp_enc, 'base64'), 'totp:' + u.id).toString();
      const step = verifyTotp(secret, String(b.totp ?? ''), Number(u.totp_last_step), +c.now);
      if (step === null) bad();
      pwFailures.delete(u.id);
      let h; try { h = hashPassword(String(b.newPassword ?? '')); } catch { throw new D.AppError('PASSWORD_POLICY'); }
      q.run('UPDATE users SET pw_hash = ?, totp_last_step = ? WHERE id = ?', h, step, u.id);
      q.run('UPDATE sessions SET revoked_at = ?, revoked_by = ? WHERE user_id = ? AND id <> ? AND revoked_at IS NULL', c.nowIso, u.id, u.id, c.session.id);
      D.audit(c, { action: 'PASSWORD_CHANGE', entityType: 'users', entityId: u.id, after: { _fp: currentFingerprint(q, keys.audit, 'users', u.id) } });
      return { ok: true };
    }],
    // a viewer sees only its own devices
    ['GET', /^\/api\/sessions$/, R, (c) => ({ sessions: q.all('SELECT s.id, s.user_id, s.device_label, s.user_agent, s.ip, s.created_at, s.last_seen_at, s.expires_at, s.revoked_at, u.display_name FROM sessions s JOIN users u ON u.id = s.user_id ORDER BY s.last_seen_at DESC LIMIT 100').filter((s) => c.user.role === 'admin' || s.user_id === c.user.id).map((s) => ({ ...s, current: s.id === c.session.id })) })],
    ['POST', /^\/api\/sessions\/([\w-]+)\/revoke$/, { write: true, admin: true }, (c, b, [id]) => {
      const r = q.run('UPDATE sessions SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL', c.nowIso, c.user.id, id);
      if (!r.changes) throw new D.AppError('NOT_FOUND', 404);
      D.audit(c, { action: 'SESSION_REVOKE', entityType: 'sessions', entityId: id, reason: b.reason ?? null });
      return { ok: true };
    }],

    ['GET', /^\/api\/dashboard$/, R, (c) => ({ ...D.dashboard(c), backup: backupStatus() })],
    ['GET', /^\/api\/investors$/, R, (c, b, m, url) => ({ investors: D.listInvestors(c, { q: url.searchParams.get('q'), status: url.searchParams.get('status') }) })],
    ['POST', /^\/api\/investors$/, W, (c, b) => ({ investor: D.createInvestor(c, b) })],
    ['GET', /^\/api\/investors\/([\w-]+)$/, R, (c, b, [id]) => ({ ...D.investorSnapshot(c, id), ledger: D.investorLedger(c, id) })],
    ['PATCH', /^\/api\/investors\/([\w-]+)$/, W, (c, b, [id]) => ({ investor: D.updateInvestor(c, id, b) })],
    ['POST', /^\/api\/investors\/([\w-]+)\/archive$/, W, (c, b, [id]) => (D.setInvestorArchived(c, id, true, b.reason), { ok: true })],
    ['POST', /^\/api\/investors\/([\w-]+)\/unarchive$/, W, (c, b, [id]) => (D.setInvestorArchived(c, id, false, b.reason), { ok: true })],

    ['POST', /^\/api\/deposits$/, W, (c, b) => D.createDeposit(c, { ...b, principal: big(b.principal), ratePpm: rate(b.ratePercent) })],
    ['POST', /^\/api\/deposits\/([\w-]+)\/cancel$/, W, (c, b, [id]) => (D.cancelDeposit(c, id, b.reason), { ok: true })],
    ['POST', /^\/api\/deposits\/([\w-]+)\/changes$/, W, (c, b, [id]) => D.addTermChange(c, id, { ...b, ratePpm: b.type === 'RATE' ? rate(b.ratePercent) : undefined, amount: b.type === 'WITHDRAW_PARTIAL' ? big(b.amount) : undefined })],
    ['POST', /^\/api\/changes\/([\w-]+)\/cancel$/, W, (c, b, [id]) => (D.cancelTermChange(c, id, b.reason), { ok: true })],

    ['GET', /^\/api\/due$/, R, (c) => ({ items: D.obligations(c, undefined, { horizonMonths: 3 }).filter((i) => !i.projected), today: c.today })],
    ['POST', /^\/api\/payments$/, W, (c, b) => D.recordPayments(c, b)],
    ['POST', /^\/api\/ledger\/([\w-]+)\/reverse$/, W, (c, b, [id]) => ({ entry: D.reverseEntry(c, id, b.reason) })],
    ['POST', /^\/api\/cash$/, W, (c, b) => ({ entry: D.recordCash(c, { ...b, amount: big(b.amount) }) })],
    ['GET', /^\/api\/cash$/, R, (c, b, m, url) => D.cashRegister(c, { from: url.searchParams.get('from'), to: url.searchParams.get('to') })],

    ['GET', /^\/api\/tasfya$/, R, (c) => {
      const pf = D.portfolio(c);
      const rows = [];
      for (const d of pf.deposits) for (const cy of d.cycles) if (d.status !== 'cancelled' && (cy.state !== 'future')) rows.push({ investorId: d.investorId, investorName: d.investor?.name, depositId: d.id, depositStart: d.startDate, cycle: { ...cy, installments: undefined }, });
      return { cycles: rows.filter((r) => r.cycle.state === 'awaiting_tasfya' || r.cycle.state === 'open' || (r.cycle.state === 'closed' && r.cycle.settlement?.outstanding !== 0n)), today: c.today };
    }],
    ['POST', /^\/api\/cycles\/([\w-]+)\/preview$/, R, (c, b, [id]) => D.previewTasfya(c, id, big(b.workValue))],
    ['POST', /^\/api\/cycles\/([\w-]+)\/close$/, W, (c, b, [id]) => D.closeTasfya(c, id, { workValue: big(b.workValue), expectedSettlement: b.expectedSettlement })],
    ['POST', /^\/api\/closures\/([\w-]+)\/reverse$/, W, (c, b, [id]) => (D.reverseTasfya(c, id, b.reason), { ok: true })],

    // Import preview: the real import runs inside a transaction that is always rolled back, so the preview shows
    // exactly what the import will do (including database checks) without changing anything.
    ['POST', /^\/api\/import\/preview$/, { noTx: true, admin: true }, (c, b) => {
      try { tx(db, () => { throw Object.assign(new Error('DRY_RUN'), { result: D.importRows(c, { ...b, requireDigest: false }) }); }); } catch (e) { if (e.message === 'DRY_RUN') return e.result; throw e; }
    }],
    ['POST', /^\/api\/import$/, { write: true, admin: true }, (c, b) => D.importRows(c, { ...b, requireDigest: true })],
    ['GET', /^\/api\/forecast$/, R, (c) => D.forecast(c)],
    ['GET', /^\/api\/reports\/period$/, R, (c, b, m, url) => D.periodReport(c, url.searchParams.get('from'), url.searchParams.get('to'))],
    ['GET', /^\/api\/receipts\/(\d{1,12})$/, R, (c, b, [n]) => D.receipt(c, n)],

    ['GET', /^\/api\/audit$/, R, (c, b, m, url) => {
      const before = Number(url.searchParams.get('before') ?? Number.MAX_SAFE_INTEGER);
      const inv = url.searchParams.get('investor');
      const rows = inv ? q.all('SELECT a.*, u.display_name FROM audit_log a LEFT JOIN users u ON u.id = a.user_id WHERE a.seq < ? AND a.investor_id = ? ORDER BY a.seq DESC LIMIT 100', before, inv)
        : q.all('SELECT a.*, u.display_name FROM audit_log a LEFT JOIN users u ON u.id = a.user_id WHERE a.seq < ? ORDER BY a.seq DESC LIMIT 100', before);
      return { entries: rows };
    }],
    ['POST', /^\/api\/export-log$/, W, (c, b) => {
      if (!['ledger', 'investors', 'due'].includes(b.what)) throw new D.AppError('INVALID_EXPORT');
      D.audit(c, { action: 'EXPORT', entityType: 'export', entityId: b.what });
      return { ok: true };
    }],
    ['GET', /^\/api\/integrity$/, R, () => {
      const chain = verifyAuditChain(q, keys.audit);
      const last = backupStatus()?.lastSuccess;
      const anchors = { file: checkAnchor(q, anchor?.read()), lastBackup: checkAnchor(q, last?.auditSeq ? { seq: last.auditSeq, hash: last.auditHead } : null) };
      for (const a of Object.values(anchors)) if (!a.ok) { chain.ok = false; chain.problems.push({ problem: a.problem }); }
      return { chain, anchors, rows: verifyRowsAgainstAudit(q, keys.audit), sqlite: q.get('PRAGMA integrity_check').integrity_check };
    }],
    ['GET', /^\/api\/backup$/, R, () => ({ status: backupStatus() })],
    ['POST', /^\/api\/backup$/, { write: true, admin: true, noTx: true }, async (c) => {
      if (!runBackup) throw new D.AppError('BACKUP_NOT_CONFIGURED', 503);
      const r = await runBackup('manual', c.user.id);
      return { result: r };
    }],
    ['GET', /^\/api\/settings$/, R, () => ({ settings: Object.fromEntries(q.all('SELECT key, value FROM settings').map((r) => [r.key, r.value])) })],
    ['PATCH', /^\/api\/settings$/, { write: true, admin: true }, (c, b) => {
      const allowed = { currency: /^.{1,8}$/u, digits: /^(latn|arab)$/, companyName: /^.{0,80}$/u };
      for (const [k, v] of Object.entries(b ?? {})) {
        if (!allowed[k] || typeof v !== 'string' || !allowed[k].test(v)) throw new D.AppError('INVALID_SETTING');
        const before = q.get('SELECT value FROM settings WHERE key = ?', k)?.value ?? null;
        q.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, v);
        D.audit(c, { action: 'SETTING_CHANGE', entityType: 'settings', entityId: k, before, after: { value: v, _fp: currentFingerprint(q, keys.audit, 'settings', k) } });
      }
      return { ok: true };
    }],
  ];

  // ------------------------------------------------------------ request handling
  function securityHeaders(res) {
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    if (secureCookies) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  }
  const send = (res, status, body, extra = {}) => {
    const s = json(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
    res.end(s);
  };
  async function readBody(req, max = MAX_BODY) {
    const chunks = []; let size = 0;
    for await (const ch of req) { size += ch.length; if (size > max) throw new D.AppError('BODY_TOO_LARGE', 413); chunks.push(ch); }
    if (!size) return {};
    let v; try { v = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new D.AppError('INVALID_JSON'); }
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new D.AppError('INVALID_JSON'); // the body is always one JSON object
    return v;
  }

  function serveStatic(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'METHOD' });
    let p; try { p = decodeURIComponent(url.pathname); } catch { return send(res, 400, { error: 'BAD_PATH' }); }
    const prefix = p.startsWith('/shared/') ? '/shared/' : '/';
    const base = STATIC_ROOTS[prefix];
    if (prefix === '/' && (p === '/' || !path.extname(p))) p = '/index.html';
    const file = path.resolve(base, '.' + p.slice(prefix === '/' ? 0 : prefix.length - 1));
    if (!file.startsWith(base + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, { error: 'NOT_FOUND' });
    const ext = path.extname(file);
    res.writeHead(200, { 'Content-Type': TYPES[ext] ?? 'application/octet-stream', 'Cache-Control': ext === '.html' || file.endsWith('sw.js') ? 'no-cache' : 'no-cache' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  }

  return async function handler(req, res) {
    securityHeaders(res);
    const url = new URL(req.url, 'http://local');
    try {
      if (!url.pathname.startsWith('/api/')) return serveStatic(req, res, url);
      const isWrite = req.method !== 'GET';
      if (isWrite) {
        // CSRF defence: JSON only, same origin (plus SameSite=Strict cookies).
        if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw new D.AppError('JSON_REQUIRED', 415);
        const origin = req.headers.origin;
        let originHost = null; try { originHost = origin ? new URL(origin).host : null; } catch { /* 'null' or garbage */ }
        if (origin && originHost !== req.headers.host) throw new D.AppError('BAD_ORIGIN', 403);
      }
      const body = isWrite ? await readBody(req, /^\/api\/import(\/preview)?$/.test(url.pathname) ? MAX_IMPORT_BODY : MAX_BODY) : {};
      if (req.method === 'POST' && url.pathname === '/api/auth/login') {
        const c = ctxBase();
        const r = tx(db, () => { try { return { ok: login(c, body, req) }; } catch (e) { return { err: e }; } }); // failed attempts are still recorded
        updateAnchor();
        if (r.err) throw r.err;
        return send(res, 200, r.ok.body, { 'Set-Cookie': r.ok.cookie });
      }
      const auth = readSession(req);
      if (!auth) throw new D.AppError('UNAUTHENTICATED', 401);
      const route = routes.find(([m, re]) => m === req.method && re.test(url.pathname));
      if (!route) throw new D.AppError('NOT_FOUND', 404);
      const [, re, opts, fn] = route;
      if (opts.write && !opts.anyRole && auth.user.role !== 'admin') throw new D.AppError('FORBIDDEN', 403);
      if (opts.admin && auth.user.role !== 'admin') throw new D.AppError('FORBIDDEN', 403);
      const params = re.exec(url.pathname).slice(1);
      const c = { ...ctxBase(), ...auth };
      if (opts.noTx) return send(res, 200, await fn(c, body, params, url));
      let status = 200, out;
      if (opts.write) {
        const key = req.headers['idempotency-key'];
        if (typeof key !== 'string' || !/^[\w-]{16,100}$/.test(key)) throw new D.AppError('IDEMPOTENCY_KEY_REQUIRED', 400);
        // the key is bound to the exact request: the same key with a different body is refused, never replayed
        const routeKey = req.method + ' ' + url.pathname + ' ' + sha256(canonical(body)).slice(0, 32);
        out = tx(db, () => {
          const prev = q.get('SELECT * FROM idempotency WHERE key = ?', key);
          if (prev) {
            if (prev.user_id !== c.user.id || prev.route !== routeKey) throw new D.AppError('IDEMPOTENCY_KEY_REUSED', 409);
            status = Number(prev.status);
            return { replay: true, ...JSON.parse(prev.response_json) };
          }
          const r = fn(c, body, params, url);
          q.run('INSERT INTO idempotency (key, user_id, route, status, response_json, created_at) VALUES (?,?,?,?,?,?)', key, c.user.id, routeKey, 200, json(r), c.nowIso);
          return r;
        });
      } else {
        out = tx(db, () => fn(c, body, params, url)); // reads may open due cycles (ensureCycles) -> same transaction rules
      }
      updateAnchor();
      for (const ev of c.afterCommit) onEvent(ev, c);
      return send(res, status, out, c.setCookie ? { 'Set-Cookie': c.setCookie } : {});
    } catch (e) {
      if (e instanceof D.AppError) return send(res, e.status, { error: e.code, details: e.details ?? null });
      if (/APPEND_ONLY|CYCLE_CLOSED|CANNOT_REVERSE_REVERSAL/.test(e.message)) return send(res, 409, { error: e.message.match(/APPEND_ONLY|CYCLE_CLOSED|CANNOT_REVERSE_REVERSAL/)[0] });
      if (/UNIQUE constraint failed/.test(e.message)) return send(res, 409, { error: 'DUPLICATE' });
      console.error(new Date().toISOString(), 'ERROR', req.method, url.pathname, e.message); // never logs bodies (no secrets)
      return send(res, 500, { error: 'INTERNAL' });
    }
  };
}
