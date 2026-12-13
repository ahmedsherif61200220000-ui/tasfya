// Creates a DEMO installation with fictitious data, for trying the app. Never use for real data.
//   node scripts/demo-seed.js            -> data-demo/
//   then: $env:DATA_DIR='data-demo'; node server/index.js
//   TOTP code for login: node scripts/demo-seed.js code <username>
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { openDb, migrate, q as makeQ, tx } from '../server/db.js';
import { deriveKeys, hashPassword, encrypt, totpAt, randomId } from '../server/crypto.js';
import { appendAudit, currentFingerprint } from '../server/audit.js';
import * as D from '../server/domain.js';
import { todayIn, addMonths } from '../shared/dates.js';

const dir = path.resolve('data-demo');
const credFile = path.join(dir, 'DEMO_CREDENTIALS.json');

if (process.argv[2] === 'code') {
  const creds = JSON.parse(fs.readFileSync(credFile, 'utf8'));
  const u = creds.users.find((x) => x.username === process.argv[3]);
  console.log(totpAt(u.totpSecret, Math.floor(Date.now() / 30000)));
  process.exit(0);
}
if (fs.existsSync(dir)) { console.error('data-demo already exists; delete it to re-seed.'); process.exit(1); }
fs.mkdirSync(dir, { recursive: true });
const master = crypto.randomBytes(32);
fs.writeFileSync(path.join(dir, 'master.key'), master.toString('base64'));
const keys = deriveKeys(master);
const db = openDb(path.join(dir, 'app.db'));
migrate(db);
const q = makeQ(db);

const users = [
  { username: 'admin1', displayName: 'المسؤول الأول', password: 'demo-' + crypto.randomBytes(6).toString('hex') },
  { username: 'admin2', displayName: 'المسؤول الثاني', password: 'demo-' + crypto.randomBytes(6).toString('hex') },
];
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
for (const u of users) {
  u.id = randomId();
  u.totpSecret = Array.from(crypto.randomBytes(32), (b) => B32[b & 31]).join('');
  q.run('INSERT INTO users (id, username, display_name, role, pw_hash, totp_enc, created_at) VALUES (?,?,?,?,?,?,?)', u.id, u.username, u.displayName, 'admin', hashPassword(u.password), encrypt(keys.field, Buffer.from(u.totpSecret), 'totp:' + u.id).toString('base64'), new Date().toISOString());
  appendAudit(q, keys.audit, { at: new Date().toISOString(), userId: 'seed', action: 'USER_CREATE', entityType: 'users', entityId: u.id, after: { username: u.username, role: 'admin', _fp: currentFingerprint(q, keys.audit, 'users', u.id) } });
}
fs.writeFileSync(credFile, JSON.stringify({ note: 'DEMO ONLY - fictitious installation', users: users.map(({ username, password, totpSecret }) => ({ username, password, totpSecret })) }, null, 2));

// Fictitious investors. Deposits dated in the past so that cycles, dues and Tasfya appear.
const today = todayIn();
const ctx = { db, q, keys, user: { id: users[0].id }, session: { id: 'seed', device_label: 'seed' }, nowIso: new Date().toISOString(), today, afterCommit: [] };
const E = (n) => BigInt(n) * 100n;
tx(db, () => {
  const a = D.createInvestor(ctx, { name: 'أحمد علي (تجريبي)', phone: '01000000001' });
  D.createDeposit(ctx, { investorId: a.id, principal: E(100000), ratePpm: 16000n, startDate: addMonths(today, -13), payout: 'monthly', tasfyaMonths: 12, method: 'نقدي' });
  D.createDeposit(ctx, { investorId: a.id, principal: E(50000), ratePpm: 16000n, startDate: addMonths(today, -9), payout: 'monthly', tasfyaMonths: 12 });
  D.createDeposit(ctx, { investorId: a.id, principal: E(200000), ratePpm: 32000n, startDate: addMonths(today, -7), payout: 'annual', tasfyaMonths: 6 });
  const m = D.createInvestor(ctx, { name: 'منى حسن (تجريبي)', phone: '01000000002' });
  D.createDeposit(ctx, { investorId: m.id, principal: E(250000), ratePpm: 16000n, startDate: addMonths(today, -3), payout: 'monthly', tasfyaMonths: 6 });
  const k = D.createInvestor(ctx, { name: 'كريم سمير (تجريبي)' });
  D.createDeposit(ctx, { investorId: k.id, principal: E(80000), ratePpm: 32000n, startDate: addMonths(today, -2), payout: 'monthly', tasfyaMonths: 12 });
  D.recordCash(ctx, { kind: 'CASH_OUT', amount: E(500000), businessDate: today, note: 'تشغيل رأس المال في العمل (تجريبي)' });
  // a few past payments for Ahmed's first deposit
  const pf = D.investorSnapshot(ctx, a.id);
  const dep = pf.deposits[0];
  const items = dep.cycles[0].installments.slice(0, 10).map((i) => ({ kind: 'PROFIT', depositId: dep.id, cycleNo: 1, installmentNo: i.no, amount: i.amount }));
  D.recordPayments(ctx, { items, businessDate: today, method: 'نقدي' });
});
db.close();
console.log(`Demo installation created in ${dir}. Credentials (fictitious) are in ${credFile}.`);
