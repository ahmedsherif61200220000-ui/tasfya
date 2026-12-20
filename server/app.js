// HTTP API as one function: Request -> Response. The same code runs in Supabase Edge Functions (Deno), in the local
// demo and in the tests (Node). It serves data only; the app's files are static pages hosted elsewhere.
import { Buffer } from 'node:buffer';
import { migrate } from './db.js';
import { sha256 } from './crypto.js';
import { Writer, canonical, verifyAuditChain, verifyRowsAgainstAudit, chainHead, checkAnchor } from './audit.js';
import * as A from './auth.js';
import * as B from './backup.js';
import * as D from './domain.js';
import * as V from './book.js';
import { AppError, fail } from './book.js';
import { todayIn } from '../shared/dates.js';
import { parseRate } from '../shared/money.js';

const KB = 1024, MAX_BODY = 256 * KB, MAX_BODY_BY_PATH = { '/api/import': 2048 * KB, '/api/import/preview': 2048 * KB, '/api/restore': 40 * 1024 * KB };
const DB_ERRORS = /APPEND_ONLY|CYCLE_CLOSED|CANNOT_REVERSE_REVERSAL|ALREADY_PAID|ALREADY_CLOSED/;
const toJson = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x));

export function createApp({ driver, keys, clock = () => new Date(), tz = 'Africa/Cairo', allowedOrigins = [] }) {
  let ready = null;
  const prepare = () => (ready ??= (async () => { await migrate(driver); return Writer.columns(driver); })().catch((e) => { ready = null; throw e; }));

  // ------------------------------------------------------------ transactions
  const context = (q, auth) => { const now = clock(); return { q, keys, tz, now, nowIso: now.toISOString(), today: todayIn(tz, now), ...auth }; };
  const read = (fn, auth) => driver.tx('read', (q) => fn(context(q, auth)));
  const write = (fn, auth) => driver.tx('write', async (q) => {
    const ctx = context(q, auth);
    ctx.w = new Writer(q, keys.audit, { columns: await prepare(), at: ctx.nowIso, userId: auth?.user.id, sessionId: auth?.session.id, device: auth?.session.device_label });
    const r = await fn(ctx);
    await ctx.w.flush();
    return r;
  });

  // ------------------------------------------------------------ routes
  const rate = (p) => { try { return parseRate(String(p)); } catch (e) { return fail(e.code ?? 'INVALID_RATE'); } };
  const done = async (p) => { await p; return { ok: true }; };
  const W = { write: true }, R = {}, ANY = { write: true, anyRole: true }; // ANY: own-account actions, allowed for every role
  const id = '([0-9a-f-]{36})';
  const routes = [
    ['GET', '/api/me', R, async (c) => ({ user: c.user, session: { id: c.session.id, device: c.session.device_label }, today: c.today, settings: await V.getSettings(c), head: await chainHead(c.q) })],
    ['POST', '/api/auth/logout', ANY, (c) => done(A.logout(c))],
    ['POST', '/api/auth/password', ANY, (c, b) => A.changePassword(c, b)],
    ['GET', '/api/sessions', R, async (c) => ({ sessions: await A.listSessions(c) })],
    ['POST', `/api/sessions/${id}/revoke`, W, (c, b, [s]) => done(A.revokeSession(c, s))],
    ['POST', '/api/names-check', W, (c, b) => done(D.setNamesCheck(c, b.check))],
    ['POST', '/api/names-check/reset', W, (c, b) => D.resetNamesCheck(c, b)],
    ['PATCH', '/api/settings', W, (c, b) => done(D.changeSettings(c, b))],

    ['GET', '/api/dashboard', R, async (c) => ({ ...await V.dashboard(c), backup: await B.backupStatus(c.q, c.now) })],
    ['GET', '/api/investors', R, async (c, b, m, s) => ({ investors: await V.listInvestors(c, { status: s.get('status') ?? 'active' }) })],
    ['POST', '/api/investors', W, (c, b) => ({ investor: D.createInvestor(c, b) })],
    ['GET', `/api/investors/${id}`, R, async (c, b, [i]) => ({ ...await V.investorSnapshot(c, i), ledger: await V.investorLedger(c, i) })],
    ['PATCH', `/api/investors/${id}`, W, async (c, b, [i]) => ({ investor: await D.updateInvestor(c, i, b) })],
    ['POST', `/api/investors/${id}/archive`, W, (c, b, [i]) => done(D.setInvestorArchived(c, i, true, b.reason))],
    ['POST', `/api/investors/${id}/unarchive`, W, (c, b, [i]) => done(D.setInvestorArchived(c, i, false, b.reason))],

    ['POST', '/api/deposits', W, (c, b) => D.createDeposit(c, { ...b, ratePpm: rate(b.ratePercent) })],
    ['POST', `/api/deposits/${id}/cancel`, W, (c, b, [d]) => done(D.cancelDeposit(c, d, b.reason))],
    ['POST', `/api/deposits/${id}/rate`, W, (c, b, [d]) => D.addRateChange(c, d, { ratePpm: rate(b.ratePercent), reason: b.reason })],
    ['POST', `/api/rate-changes/${id}/cancel`, W, (c, b, [r]) => done(D.cancelRateChange(c, r, b.reason))],
    ['POST', `/api/deposits/${id}/withdraw`, W, (c, b, [d]) => D.withdraw(c, d, b)],
    ['POST', `/api/withdrawals/${id}/cancel`, W, (c, b, [w]) => done(D.cancelWithdrawal(c, w, b.reason))],
    ['POST', `/api/deposits/${id}/cycles/(\\d{1,4})/preview`, R, async (c, b, [d, n]) => ({ figures: (await D.previewTasfya(c, d, n, b.workValue)).figures })],
    ['POST', `/api/deposits/${id}/cycles/(\\d{1,4})/close`, W, (c, b, [d, n]) => D.closeTasfya(c, d, n, b)],
    ['POST', `/api/closures/${id}/reverse`, W, (c, b, [x]) => done(D.reverseTasfya(c, x, b.reason))],
    ['GET', '/api/tasfya', R, (c) => V.tasfyaList(c)],

    ['GET', '/api/due', R, async (c) => ({ items: (await V.obligations(c, 3)).items.filter((i) => !i.projected), today: c.today })],
    ['POST', '/api/payments', W, (c, b) => D.recordPayments(c, b)],
    ['POST', `/api/ledger/${id}/reverse`, W, async (c, b, [l]) => ({ entry: await D.reverseEntry(c, l, b.reason) })],
    ['POST', '/api/cash', W, async (c, b) => ({ entry: await D.recordCash(c, b) })],
    ['GET', '/api/cash', R, (c, b, m, s) => V.cashRegister(c, { from: s.get('from'), to: s.get('to') })],
    ['GET', '/api/expenses', R, async (c) => ({ expenses: await V.listExpenses(c), today: c.today })],
    ['POST', '/api/expenses', W, (c, b) => ({ expense: D.createExpense(c, b) })],
    ['PATCH', `/api/expenses/${id}`, W, async (c, b, [e]) => ({ expense: await D.updateExpense(c, e, b) })],

    // Import preview: the real import runs inside a transaction that is always rolled back, so the preview shows
    // exactly what the import will do (including database checks) without changing anything.
    ['POST', '/api/import/preview', { own: true, admin: true }, async (auth, b) => {
      const dry = new Error('DRY_RUN');
      try { await write(async (c) => { dry.result = await D.importRows(c, { ...b, requireDigest: false }); await c.w.flush(); throw dry; }, auth); } catch (e) { if (e !== dry) throw e; }
      return dry.result;
    }],
    ['POST', '/api/import', W, (c, b) => D.importRows(c, { ...b, requireDigest: true })],

    ['GET', '/api/forecast', R, (c) => V.forecast(c)],
    ['GET', '/api/reports/period', R, (c, b, m, s) => V.periodReport(c, s.get('from'), s.get('to'))],
    ['GET', '/api/receipts/(\\d{1,12})', R, (c, b, [n]) => V.receipt(c, n)],
    ['GET', '/api/audit', R, async (c, b, m, s) => {
      const before = /^\d{1,15}$/.test(s.get('before') ?? '') ? BigInt(s.get('before')) : 10n ** 18n;
      return { entries: await c.q.all('SELECT a.*, u.display_name FROM tasfya.audit_log a LEFT JOIN tasfya.users u ON u.id = a.user_id WHERE a.seq < $1 AND ($2::text IS NULL OR a.investor_id = $2) ORDER BY a.seq DESC LIMIT 100', before, s.get('investor')) };
    }],
    ['POST', '/api/export-log', W, (c, b) => {
      if (!['ledger', 'investors', 'due'].includes(b.what)) fail('INVALID_EXPORT');
      c.w.audit({ action: 'EXPORT', entityType: 'export', entityId: b.what });
      return { ok: true };
    }],
    // the phone sends the newest audit row it has seen: if someone cut the end of the log, that row is gone
    ['GET', '/api/integrity', R, async (c, b, m, s) => {
      const chain = await verifyAuditChain(c.q, keys.audit);
      const last = (await B.backupStatus(c.q, c.now)).lastSuccess;
      const anchors = {
        phone: await checkAnchor(c.q, /^\d{1,15}$/.test(s.get('seq') ?? '') ? { seq: Number(s.get('seq')), hash: s.get('hash') } : null),
        backup: await checkAnchor(c.q, last && { seq: last.auditSeq, hash: last.auditHead }),
      };
      const rows = await verifyRowsAgainstAudit(c.q, keys.audit);
      return { ok: chain.ok && rows.ok && anchors.phone.ok && anchors.backup.ok, count: chain.count, problems: [...chain.problems, ...rows.problems, ...Object.values(anchors).filter((a) => !a.ok)].slice(0, 50) };
    }],
    ['GET', '/api/backup/download', { own: true, admin: true }, async (auth) => {
      const b = await read((c) => B.createBackup(c.q, keys, c.now), auth);
      await write((c) => { c.w.audit({ action: 'EXPORT', entityType: 'export', entityId: 'backup' }); }, auth);
      return file(b);
    }],
  ].map(([m, path, opts, fn]) => [m, new RegExp(`^${path}$`), opts, fn]);

  // ------------------------------------------------------------ replies
  const HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'" };
  const send = (status, body) => new Response(toJson(body), { status, headers: { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8' } });
  const file = (b) => new Response(b.file, { headers: { ...HEADERS, 'Content-Type': 'application/octet-stream', 'X-Backup-Sha256': b.fileSha256 } });

  async function readBody(req, max) {
    if (!/^application\/json\b/.test(req.headers.get('content-type') ?? '')) fail('JSON_REQUIRED', 415);
    const chunks = []; let size = 0;
    for await (const ch of req.body ?? []) { size += ch.length; if (size > max) fail('BODY_TOO_LARGE', 413); chunks.push(ch); }
    if (!size) return {};
    let v; try { v = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail('INVALID_JSON'); }
    if (v === null || typeof v !== 'object' || Array.isArray(v)) fail('INVALID_JSON'); // the body is always one JSON object
    // the database cannot store a NUL character or half of an emoji: refuse them here instead of failing later
    if (/\\u(0000|d[89a-f])/.test(JSON.stringify(v).replace(/\\\\/g, ''))) fail('INVALID_JSON');
    return v;
  }
  /** Some actions report a failure as {error} so that their transaction is kept (the failed attempt is recorded). */
  const unwrap = (r) => { if (r?.error) throw new AppError(r.error, r.status); return r; };

  async function handle(req, url) {
    const path = url.pathname;
    const body = req.method === 'GET' ? {} : await readBody(req, MAX_BODY_BY_PATH[path] ?? MAX_BODY);
    await prepare();

    // ---- without a session
    if (req.method === 'POST' && path === '/api/auth/login') {
      const ip = String(req.headers.get('x-forwarded-for') ?? '').split(',')[0].trim().slice(0, 64) || '?';
      return send(200, await A.login({ read, write }, body, { ip, userAgent: String(req.headers.get('user-agent') ?? '').slice(0, 200) }));
    }
    if (req.method === 'POST' && path === '/api/auth/setup') return send(200, unwrap(await write((c) => A.setupAccount(c, body))));
    if (req.method === 'POST' && path === '/api/restore') {
      return send(200, unwrap(await write(async (c) => (await A.checkRecovery(c, body.recoveryCode)) ?? B.restoreBackup(c, Buffer.from(String(body.backup ?? ''), 'base64')))));
    }
    if (path === '/api/backup/nightly') {
      if (!B.tokenOk(keys, req.headers.get('x-backup-token'))) fail('UNAUTHENTICATED', 401);
      if (req.method === 'GET') { const b = await read((c) => B.createBackup(c.q, keys, c.now)); await write((c) => B.noteExport(c.q, b)); return file(b); }
      if (req.method === 'POST') { await write((c) => B.confirmExport(c.q, body.sha256, c.now)); return send(200, { ok: true }); }
    }

    // ---- with a session
    const auth = await A.readSession(driver, req.headers.get('x-session'), clock());
    if (!auth) fail('UNAUTHENTICATED', 401);
    const route = routes.find(([m, re]) => m === req.method && re.test(path));
    if (!route) fail('NOT_FOUND', 404);
    const [, re, opts, fn] = route;
    if ((opts.admin || (opts.write && !opts.anyRole)) && auth.user.role !== 'admin') fail('FORBIDDEN', 403);
    const params = re.exec(path).slice(1);
    if (opts.own) { const r = await fn(auth, body); return r instanceof Response ? r : send(200, r); }
    if (!opts.write) return send(200, await read((c) => fn(c, body, params, url.searchParams), auth));

    const key = req.headers.get('idempotency-key');
    if (typeof key !== 'string' || !/^[\w-]{16,100}$/.test(key)) fail('IDEMPOTENCY_KEY_REQUIRED');
    // The key is bound to the exact request: the same key with a different body is refused, never replayed.
    // Encrypted texts are left out of the comparison: the same note encrypted twice never looks the same.
    const routeKey = `${req.method} ${path} ${sha256(canonical(body).replace(/"e1\.[\w-]+"/g, '"e1"')).slice(0, 32)}`;
    return send(200, unwrap(await write(async (c) => {
      const prev = await c.q.get('SELECT * FROM tasfya.idempotency WHERE key = $1', key);
      if (prev) {
        if (prev.user_id !== c.user.id || prev.route !== routeKey) fail('IDEMPOTENCY_KEY_REUSED', 409);
        return { replay: true, ...JSON.parse(prev.response_json) };
      }
      const r = await fn(c, body, params, url.searchParams);
      if (!r?.error) c.w.insert('idempotency', { key, user_id: c.user.id, route: routeKey, response_json: toJson(r), created_at: c.nowIso }, { audited: false });
      return r;
    }, auth)));
  }

  return async function app(req) {
    const url = new URL(req.url);
    const origin = req.headers.get('origin');
    const cors = origin && allowedOrigins.includes(origin) ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Expose-Headers': 'x-backup-sha256', Vary: 'Origin' } : {};
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...HEADERS, ...cors, ...(cors.Vary ? { 'Access-Control-Allow-Methods': 'GET, POST, PATCH', 'Access-Control-Allow-Headers': 'content-type, x-session, idempotency-key', 'Access-Control-Max-Age': '86400' } : {}) } });
    let res;
    try {
      if (origin && !cors.Vary) fail('BAD_ORIGIN', 403);
      res = await handle(req, url);
    } catch (e) {
      const message = String(e?.message ?? e);
      if (e instanceof AppError) res = send(e.status, { error: e.code, details: e.details ?? null });
      else if (DB_ERRORS.test(message)) res = send(409, { error: message.match(DB_ERRORS)[0] });
      else if (e?.code === '23505') res = send(409, { error: 'DUPLICATE' });
      else {
        console.error(new Date().toISOString(), 'ERROR', req.method, url.pathname, message.slice(0, 300)); // never logs bodies (no secrets)
        res = send(500, { error: 'INTERNAL' });
      }
    }
    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    return res;
  };
}
