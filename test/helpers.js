// Test harness: the real API function on a real Postgres (PGlite), a controllable clock, and clients that encrypt and
// decrypt names exactly like the phones do (public/js/vault.js).
import crypto from 'node:crypto';
import { openPglite } from '../server/driver-pglite.js';
import { createApp } from '../server/app.js';
import { deriveKeys, totpAt } from '../server/crypto.js';
import { secretToCode } from '../shared/codes.js';
import * as vault from '../public/js/vault.js';

export const ORIGIN = 'https://app.example';
export const E = (n) => (BigInt(n) * 100n).toString(); // EGP -> piasters string for the API
const PASSWORD = 'correct horse battery';

let shared = null; // one database per test file; every test starts from an empty schema
/** driver: an existing database (kept as it is) instead of a new empty one. */
export async function startTestServer({ start = '2025-01-01T09:00:00Z', master = crypto.randomBytes(20), driver } = {}) {
  if (!driver) {
    driver = shared ??= globalThis.TEST_DRIVER ? await globalThis.TEST_DRIVER() : await openPglite();
    await driver.exec('DROP SCHEMA IF EXISTS tasfya CASCADE');
  }
  if (!vault.hasKey()) await vault.unlock(new Uint8Array(20).fill(5));
  const keys = deriveKeys(master);
  const recoveryCode = await secretToCode(new Uint8Array(master), 'recovery');
  let now = new Date(start);
  const app = createApp({ driver, keys, clock: () => now, allowedOrigins: [ORIGIN] });

  async function request(method, url, { body, rawBody, headers = {}, idem, plain } = {}) {
    const h = { ...headers };
    if (method !== 'GET') { h['content-type'] ??= 'application/json'; if (idem !== false) h['idempotency-key'] = idem ?? crypto.randomUUID(); }
    const payload = method === 'GET' ? undefined : rawBody ?? JSON.stringify(body === undefined ? {} : plain ? body : await vault.sealBody(body));
    const res = await app(new Request('http://api.test' + url, { method, headers: h, body: payload }));
    if (res.headers.get('content-type') === 'application/octet-stream') return { status: res.status, file: Buffer.from(await res.arrayBuffer()), headers: res.headers };
    const raw = await res.text();
    const data = raw ? JSON.parse(raw) : null;
    return { status: res.status, raw, data: await vault.openAll(data), headers: res.headers };
  }
  const users = {};
  async function addUser(username, role = 'admin') {
    const r = await request('POST', '/api/auth/setup', { body: { mode: 'create', recoveryCode, username, displayName: username, role, password: PASSWORD }, idem: false });
    if (r.status !== 200) throw new Error('setup failed ' + JSON.stringify(r.data));
    return (users[username] = { secret: r.data.totpKey, password: PASSWORD });
  }
  const totp = (username) => totpAt(users[username].secret, Math.floor(+now / 30000));
  const tick = () => { now = new Date(+now + 31000); }; // a TOTP code is single-use: move to the next 30 s step
  async function login(username, device = 'test') {
    tick();
    const r = await request('POST', '/api/auth/login', { body: { username, password: users[username].password, totp: totp(username), deviceLabel: device }, idem: false });
    if (r.status !== 200) throw new Error('login failed ' + JSON.stringify(r.data));
    const c = (method, url, opts = {}) => request(method, url, { ...opts, headers: { 'x-session': r.data.token, ...(opts.headers ?? {}) } });
    c.token = r.data.token;
    return c;
  }
  return {
    driver, q: driver, keys, master, recoveryCode, app, request, login, addUser, totp, tick, users,
    now: () => now, setNow: (iso) => { now = new Date(iso); }, advanceDays: (n) => { now = new Date(+now + n * 864e5); },
  };
}

/** Two admins and a viewer, plus the shortcuts most tests need. `e.a` and `e.b` change after a jump in time. */
export async function env(start = '2025-01-01T09:00:00Z', opts = {}) {
  const t = await startTestServer({ start, ...opts });
  await t.addUser('ahmed'); await t.addUser('sara'); await t.addUser('viewer', 'viewer');
  const e = { t, a: await t.login('ahmed', 'phone-A'), b: await t.login('sara', 'phone-B') };
  const must = (r) => { if (r.status !== 200) throw new Error(`${r.status} ${JSON.stringify(r.data)}`); return r.data; };
  return Object.assign(e, {
    must,
    jump: async (iso) => { t.setNow(iso); e.a = await t.login('ahmed', 'phone-A'); e.b = await t.login('sara', 'phone-B'); },
    investor: async (name = 'مستثمر تجربة', phone) => must(await e.a('POST', '/api/investors', { body: { name, phone } })).investor.id,
    deposit: async (investorId, o = {}) => must(await e.a('POST', '/api/deposits', { body: { investorId, principal: E(100000), ratePercent: '1.6', startDate: '2025-01-01', payout: 'monthly', tasfyaMonths: 12, ...o } })).deposit.id,
    detail: async (id) => must(await e.a('GET', `/api/investors/${id}`)),
    cash: async () => BigInt(must(await e.a('GET', '/api/dashboard')).cash),
    pay: (c, items, businessDate) => c('POST', '/api/payments', { body: { items: [].concat(items), businessDate } }),
  });
}
