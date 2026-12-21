import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IMPORT_COLUMNS, mapHeader, normalizeImportRow, parseImportDate, excelSerialToDate, groupImportRows, importRequest } from '../shared/import.js';
import { env, E } from './helpers.js';

const err = (r, status, code) => { assert.equal(r.data?.error, code, `${r.status} ${JSON.stringify(r.data)}`); assert.equal(r.status, status); };
const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; };
const row = (o) => ({ rowNo: 2, name: 'أحمد علي', phone: '01001234567', amount: '100000', rate: '1.6', startDate: '2026-10-13', payout: 'شهري', tasfya: '12', paid: '', ...o });
const opts = { today: '2026-12-13', payoutDay: 1 };

// ------------------------------------------------------------ rules
test('import rules: header mapping in any order and with small spelling differences', () => {
  const { map, missing } = mapHeader(['المبلغ', 'إسم المستثمر', 'رقم الموبايل', 'النسبه %', 'التاريخ', 'طريقة الصرف', 'مدة التصفية', 'ملاحظات المستثمر', 'ملاحظة']);
  assert.deepEqual(missing, []);
  assert.deepEqual(map, { amount: 0, name: 1, phone: 2, rate: 3, startDate: 4, payout: 5, tasfya: 6, investorNotes: 7, depositNote: 8 });
  assert.deepEqual(mapHeader(IMPORT_COLUMNS.map((c) => c.title)).map, Object.fromEntries(IMPORT_COLUMNS.map((c, i) => [c.key, i])));
  assert.equal(mapHeader(['الاسم', 'المبلغ']).missing.length, 4);
});
test('import rules: dates (ISO, day-first, Arabic digits, Excel serial)', () => {
  for (const s of ['2026-01-15', '15/1/2026', '١٥/٠١/٢٠٢٦', '46037']) assert.equal(parseImportDate(s), '2026-01-15', s);
  assert.equal(excelSerialToDate(45658), '2025-01-01');
  for (const s of ['31/2/2026', 'next week']) assert.equal(parseImportDate(s), null, s);
});
test('import rules: values are validated and normalised', () => {
  // deposited 13 Oct: profit from November, so on 13 Dec exactly one month (November, due 1 Dec) can be paid
  const good = normalizeImportRow(row({ amount: '100,000', rate: '1.6000000000000001', phone: '1001234567', paid: '1' }), opts);
  assert.deepEqual(good.errors, []);
  assert.equal(good.value.principal, 10_000_000n);
  assert.equal(good.value.ratePpm, 16000n);
  assert.equal(good.value.phone, '01001234567', 'leading zero lost by Excel restored');
  assert.deepEqual([good.value.paidInstallments.map((i) => i.period), good.value.overdueInstallments.length], [['2026-11'], 0]);
  const codes = (o) => normalizeImportRow(row(o), opts).errors.map((e) => e.code);
  assert.deepEqual(codes({ rate: '1,6' }), ['RATE_USE_DOT']);
  assert.deepEqual(codes({ rate: '0.016' }), ['RATE_LOOKS_LIKE_FRACTION']); // a "%" formatted cell
  assert.deepEqual(codes({ amount: '100,5' }), ['INVALID_AMOUNT']);
  assert.deepEqual(codes({ amount: '-5' }), ['INVALID_AMOUNT']);
  assert.deepEqual(codes({ payout: 'كل شهرين' }), ['INVALID_PAYOUT']);
  assert.deepEqual(codes({ tasfya: '9' }), ['INVALID_TASFYA_PERIOD']);
  assert.deepEqual(codes({ startDate: '2027-01-01' }), ['IMPORT_DATE_IN_FUTURE']);
  assert.deepEqual(codes({ startDate: '2025-11-13' }), ['IMPORT_CYCLE_ALREADY_ENDED']);
  assert.deepEqual(codes({ paid: '2' }), ['PAID_MORE_THAN_DUE']);
  assert.deepEqual(codes({ payout: 'سنوي', paid: '1' }), ['PAID_MORE_THAN_DUE']);
  assert.deepEqual(codes({ name: 'x', phone: 'abc' }), ['INVALID_NAME', 'INVALID_PHONE']);
});
test('import rules: grouping by name; phones optional and shared; two existing people with the same name refused', () => {
  const v = (o) => normalizeImportRow(row(o), opts).value;
  const g = groupImportRows([v({ rowNo: 2 }), v({ rowNo: 3, name: 'احمد  على', phone: '' }), v({ rowNo: 4, name: 'سارة' })], [{ id: 'x1', name: 'ساره', phone: null }]);
  assert.deepEqual(g.errors, []);
  assert.deepEqual(g.groups.map((x) => [x.rows.length, x.existing?.id ?? null]), [[2, null], [1, 'x1']]);
  assert.deepEqual(groupImportRows([v({}), v({ rowNo: 3, phone: '01112223334' })]).errors, [{ rowNo: 3, field: 'phone', code: 'SAME_NAME_OTHER_PHONE' }]);
  assert.deepEqual(groupImportRows([v({})], [{ id: '1', name: 'أحمد علي' }, { id: '2', name: 'احمد علي' }]).errors.map((e) => e.code), ['IMPORT_AMBIGUOUS_NAME']);
});

// ------------------------------------------------------------ phone -> server
/** What the import screen does: check the rows, match names with the decrypted list, build the request. */
async function prepare(e, raws) {
  const investors = ok(await e.a('GET', '/api/investors')).investors;
  const rows = raws.map((r) => ({ raw: r, ...normalizeImportRow(r, opts) }));
  const g = groupImportRows(rows.map((r) => r.value), investors);
  assert.deepEqual([rows.flatMap((r) => r.errors), g.errors], [[], []]);
  return importRequest(g.groups, raws);
}
const raws = [
  row({ rowNo: 2, paid: '1', depositNote: 'كانت 12.5% زمان' }),
  row({ rowNo: 3, amount: '50000', startDate: '2026-12-01' }),
  row({ rowNo: 4, name: 'منى حسن', phone: '', amount: '200000', rate: '3.2', payout: 'سنوي', tasfya: '6', startDate: '2026-07-01' }),
];
test('import API: preview == import, all or nothing, cash unchanged, existing investor matched, audited', async () => {
  const e = await env('2026-12-13T09:00:00Z');
  const existing = await e.investor('مني حسن', '01112223334'); // spelled differently: still the same person
  const cash = await e.cash();
  const groups = await prepare(e, raws);
  const prev = ok(await e.a('POST', '/api/import/preview', { body: { groups }, idem: false }));
  const s = prev.summary;
  assert.deepEqual([s.investorsNew, s.investorsExisting, s.deposits, s.capital, s.monthlyProfit, s.paidCount, s.paidAmount], [1, 1, 3, E(350000), E(8800), 1, E(1600)]);
  assert.equal(ok(await e.a('GET', '/api/investors')).investors.length, 1, 'the preview changed nothing');
  assert.equal(await e.cash(), cash);
  const v = await e.t.login('viewer');
  err(await v('POST', '/api/import', { body: { groups, expectedDigest: prev.digest } }), 403, 'FORBIDDEN');
  err(await v('POST', '/api/import/preview', { body: { groups } }), 403, 'FORBIDDEN');
  err(await e.a('POST', '/api/import', { body: { groups } }), 409, 'IMPORT_PLAN_CHANGED'); // not confirmed
  const key = 'import-key-0000000001', body = { groups, expectedDigest: prev.digest };
  assert.deepEqual(ok(await e.a('POST', '/api/import', { body, idem: key })).summary, s);
  assert.equal(ok(await e.a('POST', '/api/import', { body, idem: key })).replay, true, 'a retry does not import twice');
  const list = ok(await e.a('GET', '/api/investors')).investors;
  assert.equal(list.length, 2);
  const d = await e.detail(list.find((i) => i.name === 'أحمد علي').id);
  assert.deepEqual(d.deposits[0].cycles[0].installments.slice(0, 2).map((i) => i.status), ['paid', 'upcoming']);
  assert.deepEqual(d.deposits.map((x) => x.note), ['كانت 12.5% زمان', 'sys:IMPORTED']);
  assert.equal((await e.detail(existing)).deposits.length, 1);
  const dash = ok(await e.a('GET', '/api/dashboard'));
  assert.deepEqual([dash.cash, dash.activeCapital], [cash.toString(), E(350000)], 'the import does not change the cash register');
  assert.ok(ok(await e.a('GET', '/api/audit')).entries.some((x) => x.action === 'IMPORT'));
  assert.deepEqual(ok(await e.a('GET', '/api/integrity')).problems, []);
  assert.ok((await prepare(e, raws)).every((g) => g.investorId), 'the same file again matches the investors it created');
});
test('import API: changed meanwhile -> refused; one invalid row -> nothing imported, errors listed with their rows; limits', async () => {
  const e = await env('2026-12-13T09:00:00Z');
  const groups = await prepare(e, raws);
  const { digest } = ok(await e.a('POST', '/api/import/preview', { body: { groups } }));
  await e.investor('شخص أضافه المسؤول التاني');
  err(await e.a('POST', '/api/import', { body: { groups, expectedDigest: digest } }), 409, 'IMPORT_PLAN_CHANGED');
  const g = (rows) => [{ name: 'سارة', rows }];
  const preview = (gs) => e.a('POST', '/api/import/preview', { body: { groups: gs } });
  const bad = await preview(g([row({ rowNo: 2 }), row({ rowNo: 3, rate: '1,6' }), row({ rowNo: 4, amount: 'مئة' })]));
  err(bad, 400, 'IMPORT_INVALID');
  assert.deepEqual(bad.data.details.errors.map((x) => `${x.rowNo}:${x.code}`), ['3:RATE_USE_DOT', '4:INVALID_AMOUNT']);
  err(await preview(g(['garbage'])), 400, 'IMPORT_INVALID');
  err(await preview([]), 400, 'IMPORT_EMPTY');
  err(await preview(g(Array.from({ length: 501 }, () => row({})))), 400, 'IMPORT_TOO_MANY');
  err(await preview([{ investorId: 'x', rows: [row({})] }]), 409, 'IMPORT_PLAN_CHANGED');
  assert.equal(ok(await e.a('GET', '/api/investors')).investors.length, 1);
});
test('import API: 500 investors with long notes fit in one request and stay quick', async () => {
  const e = await env('2026-12-13T09:00:00Z');
  const big = Array.from({ length: 500 }, (_, i) => row({ rowNo: i + 2, name: 'مستثمر رقم ' + i, phone: '', paid: '1', depositNote: 'ملاحظة طويلة '.repeat(35) }));
  const groups = await prepare(e, big);
  const { digest, summary } = ok(await e.a('POST', '/api/import/preview', { body: { groups } }));
  assert.equal(summary.deposits, 500);
  ok(await e.a('POST', '/api/import', { body: { groups, expectedDigest: digest } }));
  const cpu = async (u) => { const c = process.cpuUsage(); ok(await e.a('GET', u)); const d = process.cpuUsage(c); return Math.round((d.user + d.system) / 1000); };
  const took = {};
  for (const u of ['/api/dashboard', '/api/investors', '/api/due', '/api/forecast', '/api/integrity']) took[u] = await cpu(u);
  console.log('CPU ms incl. the database and decryption:', JSON.stringify(took));
  err(await e.a('POST', '/api/investors', { body: { name: 'x'.repeat(100), notes: 'ن'.repeat(200000) } }), 413, 'BODY_TOO_LARGE');
});
