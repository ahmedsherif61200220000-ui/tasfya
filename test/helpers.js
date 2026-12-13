// Test harness: a real HTTP server on an ephemeral port, a temp data dir, a controllable clock.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { openDb, migrate, q as makeQ } from '../server/db.js';
import { createApp } from '../server/app.js';
import { deriveKeys, hashPassword, newTotpSecret, encrypt, totpAt, randomId } from '../server/crypto.js';
import { createBackup, readState } from '../server/backup.js';
import { appendAudit, currentFingerprint } from '../server/audit.js';
import { fileAnchor } from '../server/anchor.js';

export async function startTestServer({ start = '2025-01-01T09:00:00Z' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tasfya-test-'));
  const dbPath = path.join(dir, 'app.db');
  const db = openDb(dbPath);
  migrate(db);
  const keys = deriveKeys(crypto.randomBytes(32));
  let now = new Date(start);
  const clock = () => now;
  const backupDir = path.join(dir, 'backups');
  // same contract as server/index.js: failures are reported, not thrown
  const runBackup = (reason) => createBackup({ db, keys, dir: backupDir, reason, schemaVersion: 1, now: clock() }).catch((e) => ({ error: e.message }));
  const anchor = fileAnchor(path.join(dir, 'audit-anchor.json'));
  const app = createApp({ db, keys, clock, runBackup, anchor, trustProxy: true, backupStatus: () => readState(backupDir) });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const q = makeQ(db);

  const users = {};
  function addUser(username, role = 'admin', password = 'correct horse battery') {
    const id = randomId(); const secret = newTotpSecret();
    q.run('INSERT INTO users (id, username, display_name, role, pw_hash, totp_enc, created_at) VALUES (?,?,?,?,?,?,?)', id, username, username, role, hashPassword(password), encrypt(keys.field, Buffer.from(secret), 'totp:' + id).toString('base64'), now.toISOString());
    appendAudit(q, keys.audit, { at: now.toISOString(), userId: 'test', action: 'USER_CREATE', entityType: 'users', entityId: id, after: { username, role, _fp: currentFingerprint(q, keys.audit, 'users', id) } });
    users[username] = { id, secret, password };
    return users[username];
  }
  const totp = (username) => totpAt(users[username].secret, Math.floor(+now / 1000 / 30));

  async function request(method, url, { body, cookie, headers = {}, idem } = {}) {
    const h = { ...headers };
    if (body !== undefined || method !== 'GET') h['content-type'] ??= 'application/json';
    if (cookie) h.cookie = cookie;
    if (method !== 'GET' && idem !== false) h['idempotency-key'] = idem ?? crypto.randomUUID();
    const res = await fetch(base + url, { method, headers: h, body: body === undefined ? (method === 'GET' ? undefined : '{}') : JSON.stringify(body) });
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, headers: res.headers };
  }
  async function login(username, device = 'test') {
    now = new Date(+now + 31000); // a TOTP code is single-use: move to the next 30 s step
    const r = await request('POST', '/api/auth/login', { body: { username, password: users[username].password, totp: totp(username), deviceLabel: device }, idem: false });
    if (r.status !== 200) throw new Error('login failed ' + JSON.stringify(r.data));
    const cookie = r.headers.get('set-cookie').split(';')[0];
    // client helper bound to this session
    const proof = r.data.proof;
    const c = (method, url, opts = {}) => request(method, url, { ...opts, cookie, headers: { 'x-session-proof': proof, ...(opts.headers ?? {}) } });
    c.proof = proof;
    c.cookie = cookie;
    return c;
  }
  return {
    dir, dbPath, db, q, keys, base, backupDir, anchor, request, login, addUser, totp, users,
    setNow: (iso) => { now = new Date(iso); }, advanceDays: (n) => { now = new Date(+now + n * 864e5); },
    close: async () => { await new Promise((r) => server.close(r)); db.close(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

export const E = (n) => (BigInt(n) * 100n).toString(); // EGP -> piasters string for the API
