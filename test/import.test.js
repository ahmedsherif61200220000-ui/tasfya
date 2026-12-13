import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { readXlsx } from '../public/js/xlsx-read.js';
import { buildXlsx } from '../public/js/xlsx.js';
import { IMPORT_COLUMNS, mapHeader, sheetToRows, normalizeImportRow, parseImportDate, excelSerialToDate, groupImportRows } from '../shared/import.js';
import { startTestServer, E } from './helpers.js';

const HEADER = IMPORT_COLUMNS.map((c) => c.title);
const row = (o) => ({ rowNo: 2, name: 'أحمد علي', phone: '01001234567', amount: '100000', rate: '1.6', startDate: '2026-10-13', payout: 'شهري', tasfya: '12', paid: '', ...o });

// ------------------------------------------------------------ rules
test('import rules: header mapping in any order and with small spelling differences', () => {
  const { map, missing } = mapHeader(['المبلغ', 'إسم المستثمر', 'رقم الموبايل', 'النسبه %', 'التاريخ', 'طريقة الصرف', 'مدة التصفية', 'ملاحظات المستثمر', 'ملاحظة']);
  assert.deepEqual(missing, []);
  assert.deepEqual(map, { amount: 0, name: 1, phone: 2, rate: 3, startDate: 4, payout: 5, tasfya: 6, investorNotes: 7, depositNote: 8 });
  assert.deepEqual(mapHeader(['الاسم', 'المبلغ']).missing, ['النسبة الشهرية %', 'تاريخ بداية الدورة الحالية', 'الصرف (شهري/سنوي)', 'التصفية (6/12)']);
});

test('import rules: dates (ISO, day-first, Arabic digits, Excel serial)', () => {
  assert.equal(parseImportDate('2026-01-15'), '2026-01-15');
  assert.equal(parseImportDate('15/1/2026'), '2026-01-15');
  assert.equal(parseImportDate('١٥/٠١/٢٠٢٦'), '2026-01-15');
  assert.equal(parseImportDate('46037'), '2026-01-15');
  assert.equal(excelSerialToDate(45658), '2025-01-01');
  assert.equal(parseImportDate('31/2/2026'), null);
  assert.equal(parseImportDate('next week'), null);
});

test('import rules: values are validated and normalised', () => {
  const today = '2026-12-13';
  const ok = normalizeImportRow(row({ amount: '100,000', rate: '1.6000000000000001', phone: '1001234567', paid: '2' }), today);
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.value.principal, 10_000_000n);
  assert.equal(ok.value.ratePpm, 16000n);
  assert.equal(ok.value.phone, '01001234567', 'leading zero lost by Excel restored');
  assert.equal(ok.value.paidInstallments.length, 2); // due 13 Nov, 13 Dec
  assert.equal(ok.value.overdueInstallments.length, 0);
  const codes = (o) => normalizeImportRow(row(o), today).errors.map((e) => e.code);
  assert.deepEqual(codes({ rate: '1,6' }), ['RATE_USE_DOT']);
  assert.deepEqual(codes({ rate: '0.016' }), ['RATE_LOOKS_LIKE_FRACTION']); // a "%" formatted cell
  assert.deepEqual(codes({ amount: '100,5' }), ['INVALID_AMOUNT']);
  assert.deepEqual(codes({ amount: '-5' }), ['INVALID_AMOUNT']);
  assert.deepEqual(codes({ payout: 'كل شهرين' }), ['INVALID_PAYOUT']);
  assert.deepEqual(codes({ tasfya: '9' }), ['INVALID_TASFYA_PERIOD']);
  assert.deepEqual(codes({ startDate: '2027-01-01' }), ['IMPORT_DATE_IN_FUTURE']);
  assert.deepEqual(codes({ startDate: '2025-12-13' }), ['IMPORT_CYCLE_ALREADY_ENDED']);
  assert.deepEqual(codes({ paid: '3' }), ['PAID_MORE_THAN_DUE']);
  assert.deepEqual(codes({ payout: 'سنوي', paid: '1' }), ['PAID_MORE_THAN_DUE']);
  assert.deepEqual(codes({ name: 'x', phone: 'abc' }), ['INVALID_NAME', 'INVALID_PHONE']);
});

test('import rules: grouping by phone, conflicting names refused', () => {
  const v = (o) => normalizeImportRow(row(o), '2026-12-13').value;
  const g = groupImportRows([v({ rowNo: 2 }), v({ rowNo: 3, amount: '50000' }), v({ rowNo: 4, name: 'سارة', phone: '' }), v({ rowNo: 5, name: 'سارة', phone: '' })]);
  assert.equal(g.groups.length, 2);
  assert.deepEqual(g.groups.map((x) => x.rows.length), [2, 2]);
  const bad = groupImportRows([v({ rowNo: 2 }), v({ rowNo: 3, name: 'شخص آخر' })]);
  assert.deepEqual(bad.errors, [{ rowNo: 3, field: 'name', code: 'SAME_PHONE_OTHER_NAME' }]);
});

// ------------------------------------------------------------ reader
function deflatedZip(entries) { // a ZIP with "deflate" entries, like the files Excel and LibreOffice write
  const parts = [], central = []; let off = 0;
  for (const [name, text] of Object.entries(entries)) {
    const nb = Buffer.from(name), raw = Buffer.from(text), comp = zlib.deflateRawSync(raw);
    const crc = zlib.crc32(raw);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nb.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(off, 42);
    parts.push(lh, nb, comp); central.push(ch, nb); off += 30 + nb.length + comp.length;
  }
  const cd = Buffer.concat(central); const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return new Uint8Array(Buffer.concat([...parts, cd, end]));
}

test('xlsx reader: round-trip with our writer (stored entries)', async () => {
  const bytes = buildXlsx('بيانات', [HEADER, ['أحمد <علي>', '01001234567', '', { money: '100000.50' }, { money: '1.6' }, '2026-10-13', 'شهري', { int: 12 }, { int: 2 }, '']]);
  const { sheetName, rows } = await readXlsx(bytes);
  assert.equal(sheetName, 'بيانات');
  assert.deepEqual(rows[1].slice(0, 9), ['أحمد <علي>', '01001234567', '', '100000.50', '1.6', '2026-10-13', 'شهري', '12', '2']);
});

test('xlsx reader: deflate entries, shared strings, rich text, gaps, date serials, formulas not evaluated', async () => {
  const wb = '<?xml version="1.0"?><workbook xmlns="x" xmlns:r="r"><sheets><sheet name="Sheet &amp; 1" sheetId="1" r:id="rId7"/></sheets></workbook>';
  const rels = '<Relationships><Relationship Id="rId7" Type="t" Target="worksheets/data.xml"/></Relationships>';
  const ss = '<sst><si><t>الاسم</t></si><si><r><t>كريم </t></r><r><t>سمير</t></r></si><si><t xml:space="preserve">شهري</t></si></sst>';
  const sheet = '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row>' +
    '<row r="3"><c r="A3" t="s"><v>1</v></c><c r="C3"><v>1.6000000000000001</v></c><c r="D3" s="4"><v>46037</v></c><c r="E3" t="s"><v>2</v></c><c r="F3"><f>SUM(1,2)</f><v>3</v></c></row></sheetData></worksheet>';
  const { sheetName, rows } = await readXlsx(deflatedZip({ 'xl/workbook.xml': wb, 'xl/_rels/workbook.xml.rels': rels, 'xl/sharedStrings.xml': ss, 'xl/worksheets/data.xml': sheet }));
  assert.equal(sheetName, 'Sheet & 1');
  assert.deepEqual(rows[0], ['الاسم']);
  assert.deepEqual(rows[1], []);
  assert.deepEqual(rows[2], ['كريم سمير', '', '1.6000000000000001', '46037', 'شهري', '3']);
});

test('xlsx reader: not a spreadsheet -> clear error', async () => {
  await assert.rejects(readXlsx(new TextEncoder().encode('hello, this is not a zip')), /XLSX_NOT_ZIP/);
  const { rows, missing } = sheetToRows([['', ''], ['الاسم', 'المبلغ']]);
  assert.deepEqual(rows, []); assert.equal(missing.length, 4);
});

// ------------------------------------------------------------ server
test('import API: preview == import, all or nothing, cash unchanged, existing investor matched, audited', async (tc) => {
  const t = await startTestServer({ start: '2026-12-13T09:00:00Z' });
  tc.after(() => t.close());
  t.addUser('ahmed'); t.addUser('viewer', 'viewer');
  const a = await t.login('ahmed');
  const existing = (await a('POST', '/api/investors', { body: { name: 'منى حسن', phone: '01112223334' } })).data.investor.id;
  const rows = [
    row({ rowNo: 2, paid: '2' }),                                                          // 100,000 @1.6, 2 installments already paid
    row({ rowNo: 3, amount: '50000', startDate: '2026-12-01', paid: '' }),                // same investor (same phone)
    row({ rowNo: 4, name: 'منى حسن', phone: '01112223334', amount: '200000', rate: '3.2', payout: 'سنوي', tasfya: '6', startDate: '2026-07-01' }),
  ];
  const cashBefore = (await a('GET', '/api/dashboard')).data.cash;
  const prev = await a('POST', '/api/import/preview', { body: { rows, fileName: 'قديم.xlsx' } });
  assert.equal(prev.status, 200, JSON.stringify(prev.data));
  const s = prev.data.summary;
  assert.deepEqual([s.investorsNew, s.investorsExisting, s.deposits, s.capital, s.monthlyProfit, s.paidCount, s.paidAmount], [1, 1, 3, E(350000), E(8800), 2, E(3200)]);
  assert.equal(prev.data.rows[2].existing, 'منى حسن');
  // the preview changed nothing
  assert.equal((await a('GET', '/api/investors')).data.investors.length, 1);
  assert.equal((await a('GET', '/api/dashboard')).data.cash, cashBefore);
  // the viewer cannot import
  const v = await t.login('viewer');
  assert.equal((await v('POST', '/api/import', { body: { rows, expectedDigest: prev.data.digest } })).status, 403);
  // without the confirmed plan the import is refused
  assert.equal((await a('POST', '/api/import', { body: { rows } })).data.error, 'IMPORT_PLAN_CHANGED');
  const key = 'import-key-0000000001';
  const imp = await a('POST', '/api/import', { body: { rows, fileName: 'قديم.xlsx', expectedDigest: prev.data.digest }, idem: key });
  assert.equal(imp.status, 200, JSON.stringify(imp.data));
  assert.deepEqual(imp.data.summary, s);
  // a retry of the same request does not import twice
  assert.equal((await a('POST', '/api/import', { body: { rows, fileName: 'قديم.xlsx', expectedDigest: prev.data.digest }, idem: key })).data.replay, true);
  const list = (await a('GET', '/api/investors')).data.investors;
  assert.equal(list.length, 2);
  const ahmed = list.find((i) => i.phone === '01001234567');
  const d = (await a('GET', `/api/investors/${ahmed.id}`)).data;
  assert.equal(d.deposits.length, 2);
  assert.deepEqual(d.deposits[0].cycles[0].installments.slice(0, 2).map((i) => i.status), ['paid', 'paid']);
  assert.equal((await a('GET', `/api/investors/${existing}`)).data.deposits.length, 1);
  assert.equal((await a('GET', '/api/dashboard')).data.cash, cashBefore, 'the import does not change the cash register');
  assert.equal((await a('GET', '/api/dashboard')).data.activeCapital, E(350000));
  assert.ok((await a('GET', '/api/audit')).data.entries.some((e) => e.action === 'IMPORT' && e.reason === 'قديم.xlsx'));
  const integrity = (await a('GET', '/api/integrity')).data;
  assert.ok(integrity.chain.ok && integrity.rows.ok, JSON.stringify(integrity));
  // importing the same file again now matches the investors it created (no duplicates)
  const again = await a('POST', '/api/import/preview', { body: { rows } });
  assert.deepEqual([again.data.summary.investorsNew, again.data.summary.investorsExisting], [0, 2]);
});

test('import API: one invalid row -> nothing imported, every error listed with its row', async (tc) => {
  const t = await startTestServer({ start: '2026-12-13T09:00:00Z' });
  tc.after(() => t.close());
  t.addUser('ahmed');
  const a = await t.login('ahmed');
  const rows = [row({ rowNo: 2 }), row({ rowNo: 3, name: 'سارة', phone: '', rate: '1,6' }), row({ rowNo: 4, name: 'منى', phone: '', amount: 'مئة' }), 'garbage'];
  const r = await a('POST', '/api/import/preview', { body: { rows } });
  assert.equal(r.status, 400);
  assert.equal(r.data.error, 'IMPORT_INVALID');
  assert.deepEqual(r.data.details.errors.map((e) => `${e.rowNo}:${e.code}`), ['3:RATE_USE_DOT', '4:INVALID_AMOUNT', '5:INVALID_ROW']);
  const imp = await a('POST', '/api/import', { body: { rows, expectedDigest: 'x' } });
  assert.equal(imp.status, 400);
  assert.equal((await a('GET', '/api/investors')).data.investors.length, 0);
  assert.equal((await a('POST', '/api/import/preview', { body: { rows: [] } })).data.error, 'IMPORT_EMPTY');
  assert.equal((await a('POST', '/api/import/preview', { body: { rows: Array.from({ length: 501 }, () => row({})) } })).data.error, 'IMPORT_TOO_MANY');
  // 500 rows with long Arabic notes (~500 KB) fit; the 256 KB limit of the other routes would refuse them
  const big = Array.from({ length: 500 }, (_, i) => row({ rowNo: i + 2, phone: '0100' + String(1000000 + i), name: 'مستثمر رقم ' + i, depositNote: 'ملاحظة طويلة '.repeat(35) }));
  const pb = await a('POST', '/api/import/preview', { body: { rows: big } });
  assert.equal(pb.status, 200, JSON.stringify(pb.data).slice(0, 300));
  assert.equal(pb.data.summary.deposits, 500);
  assert.equal((await a('POST', '/api/investors', { body: { name: 'x'.repeat(100), notes: 'ن'.repeat(200000) } })).status, 413);
});
