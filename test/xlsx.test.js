import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildXlsx } from '../public/js/xlsx.js';

// reads back the stored (uncompressed) ZIP the writer produces, checking every CRC
function unzip(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = {}; let p = 0; const dec = new TextDecoder('utf-8', { fatal: true });
  const { createHash } = globalThis; void createHash;
  while (dv.getUint32(p, true) === 0x04034b50) {
    assert.equal(dv.getUint16(p + 8, true), 0, 'stored entry');
    const crc = dv.getUint32(p + 14, true), size = dv.getUint32(p + 18, true), nlen = dv.getUint16(p + 26, true);
    const name = dec.decode(bytes.subarray(p + 30, p + 30 + nlen));
    const data = bytes.subarray(p + 30 + nlen, p + 30 + nlen + size);
    assert.equal(crc32(data), crc, `crc of ${name}`);
    out[name] = dec.decode(data); p += 30 + nlen + size;
  }
  assert.equal(dv.getUint32(p, true), 0x02014b50, 'central directory follows the entries');
  return out;
}
function crc32(b) { let c = 0xffffffff; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; } return (c ^ 0xffffffff) >>> 0; }

test('xlsx: valid package, RTL sheet, exact amounts, no formula injection', () => {
  const rows = [['الاسم', 'المبلغ', 'رقم'], ['أحمد <&> "x"', { money: '-1600.50' }, { int: 7 }], ['=HYPERLINK("http://evil")', { money: '123456789012.34' }, '']];
  const files = unzip(buildXlsx('المستثمرون', rows));
  assert.deepEqual(Object.keys(files).sort(), ['[Content_Types].xml', '_rels/.rels', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml']);
  const s = files['xl/worksheets/sheet1.xml'];
  assert.match(s, /rightToLeft="1"/);
  assert.match(s, /<c r="B2" s="1"><v>-1600.50<\/v><\/c>/);
  assert.match(s, /<c r="C2"><v>7<\/v><\/c>/);
  assert.match(s, /<c r="B3" s="1"><v>123456789012.34<\/v><\/c>/);
  assert.match(s, /أحمد &lt;&amp;&gt; &quot;x&quot;/);
  assert.ok(!s.includes('<f>'), 'no formula elements');
  assert.match(s, /<c r="A3" t="inlineStr"><is><t xml:space="preserve">=HYPERLINK\(&quot;http:\/\/evil&quot;\)<\/t><\/is><\/c>/);
  assert.match(files['xl/workbook.xml'], /<sheet name="المستثمرون"/);
});

test('xlsx: a non-numeric "money" value is written as text, never as a number', () => {
  const s = unzip(buildXlsx('x', [['a'], [{ money: '1e5' }]]))['xl/worksheets/sheet1.xml'];
  assert.match(s, /<c r="A2" t="inlineStr"><is><t xml:space="preserve">1e5<\/t>/);
});
