import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { readXlsx } from '../public/js/xlsx-read.js';
import { buildXlsx } from '../public/js/xlsx.js';
import { IMPORT_COLUMNS, sheetToRows } from '../shared/import.js';

const HEADER = IMPORT_COLUMNS.map((c) => c.title);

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
