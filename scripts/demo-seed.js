// Fictitious data for the local demo (server/dev.js). Everything goes through the real API, as two phones would do.
//   node scripts/demo-seed.js code admin1     -> the current authenticator code of a demo user
import crypto from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { totpAt } from '../server/crypto.js';
import * as vault from '../public/js/vault.js';
import { secretToCode } from '../shared/codes.js';
import { addMonths, todayIn } from '../shared/dates.js';

const codeNow = (secret, now = Date.now()) => totpAt(secret, Math.floor(now / 30000));
export async function seed({ driver, keys, recoveryCode, createApp }) {
  // the set-up happens "15 minutes ago", so that the demo users' codes are not used up
  const t0 = Date.now() - 15 * 60e3;
  const app = createApp({ driver, keys, clock: () => new Date(t0) });
  const names = crypto.randomBytes(20);
  await vault.unlock(names);
  let token = null;
  const call = async (method, url, body) => {
    const res = await app(new Request('http://localhost' + url, { method, headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID(), ...(token ? { 'x-session': token } : {}) }, body: body && JSON.stringify(await vault.sealBody(body)) }));
    const data = await res.json();
    if (!res.ok) throw new Error(`${method} ${url}: ${data.error}`);
    return data;
  };
  const users = [];
  for (const [username, displayName] of [['admin1', 'المسؤول الأول'], ['admin2', 'المسؤول الثاني']]) {
    const password = 'demo-' + crypto.randomBytes(6).toString('hex');
    const r = await call('POST', '/api/auth/setup', { mode: 'create', recoveryCode, username, displayName, role: 'admin', password });
    users.push({ username, password, totpSecret: r.totpKey });
  }
  token = (await call('POST', '/api/auth/login', { username: 'admin1', password: users[0].password, totp: codeNow(users[0].totpSecret, t0), deviceLabel: 'بيانات تجريبية' })).token;
  await call('POST', '/api/names-check', { check: await vault.makeCheck(names) });
  const today = todayIn(), E = (n) => String(n * 100), day = (months, d) => addMonths(today.slice(0, 8) + '01', -months).slice(0, 8) + d;
  const investor = async (name, phone, notes) => (await call('POST', '/api/investors', { name, phone, notes })).investor.id;
  const deposit = async (investorId, amount, ratePercent, startDate, payout, tasfyaMonths, note) => (await call('POST', '/api/deposits', { investorId, principal: E(amount), ratePercent, startDate, payout, tasfyaMonths, method: 'نقدي', note })).deposit.id;
  const ahmed = await investor('أحمد علي (تجريبي)', '01000000001');
  const d1 = await deposit(ahmed, 100000, '1.6', day(14, '15'), 'monthly', 12);
  await deposit(ahmed, 50000, '1.6', day(9, '10'), 'monthly', 12);
  await deposit(ahmed, 200000, '3.2', day(7, '01'), 'annual', 6);
  const mona = await investor('منى حسن (تجريبي)', '01000000002', 'لها أيضاً 1,000 يورو بدون ربح');
  const d4 = await deposit(mona, 250000, '1.6', day(3, '20'), 'monthly', 6);
  await deposit(await investor('كريم سمير (تجريبي)'), 80000, '3.2', day(2, '05'), 'monthly', 12);
  await call('POST', '/api/cash', { kind: 'CASH_OUT', amount: E(500000), businessDate: today, note: 'تشغيل رأس المال في العمل (تجريبي)' });
  const { deposits } = await call('GET', '/api/investors/' + ahmed);
  const items = deposits[0].cycles[0].installments.slice(0, 10).map((i) => ({ kind: 'PROFIT', depositId: d1, cycleNo: 1, installmentNo: i.no, amount: i.amount }));
  await call('POST', '/api/payments', { items, businessDate: today, method: 'نقدي' });
  await call('POST', `/api/deposits/${d4}/withdraw`, { type: 'PARTIAL', amount: E(50000), businessDate: day(1, '12'), reason: 'طلب جزءاً من رأس المال (تجريبي)' });
  await call('POST', '/api/expenses', { name: 'صدقة (تجريبي)', amount: E(3000), startMonth: addMonths(today, -1).slice(0, 7) });
  return { note: 'DEMO ONLY - fictitious installation', users, namesCode: await secretToCode(new Uint8Array(names), 'names') };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2] === 'code') {
  const u = JSON.parse(fs.readFileSync('data-demo-v6/DEMO_CREDENTIALS.json', 'utf8')).users.find((x) => x.username === process.argv[3]);
  console.log(codeNow(u.totpSecret));
}
