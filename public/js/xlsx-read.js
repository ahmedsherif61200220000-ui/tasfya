// Minimal XLSX reader (first sheet only, values only), no library. Runs in the browser and in Node (tests):
// the ZIP container is read by hand and "deflate" entries are inflated with the built-in DecompressionStream.
// Nothing is evaluated: formulas are never computed, only the value Excel stored for the cell is used.

const LIMIT_BYTES = 10 * 1024 * 1024; // refuse oversized files (and zip bombs) early

async function inflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader(); const parts = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length; if (size > LIMIT_BYTES * 5) throw new Error('XLSX_TOO_LARGE');
    parts.push(value);
  }
  const out = new Uint8Array(size); let p = 0;
  for (const b of parts) { out.set(b, p); p += b.length; }
  return out;
}

async function unzip(bytes, wanted) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('XLSX_NOT_ZIP');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  const files = {};
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('XLSX_BAD_ZIP');
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true), off = dv.getUint32(p + 42, true);
    const name = dec.decode(bytes.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + xlen + clen;
    if (!wanted(name)) continue;
    const lnlen = dv.getUint16(off + 26, true), lxlen = dv.getUint16(off + 28, true);
    const data = bytes.subarray(off + 30 + lnlen + lxlen, off + 30 + lnlen + lxlen + csize);
    if (method === 0) files[name] = dec.decode(data);
    else if (method === 8) files[name] = dec.decode(await inflateRaw(data));
    else throw new Error('XLSX_UNSUPPORTED_COMPRESSION');
  }
  return files;
}

const unescapeXml = (s) => s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_, e) => {
  const k = e.toLowerCase();
  if (k === 'lt') return '<'; if (k === 'gt') return '>'; if (k === 'amp') return '&'; if (k === 'quot') return '"'; if (k === 'apos') return "'";
  return String.fromCodePoint(k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10));
});
const attrs = (s) => Object.fromEntries([...s.matchAll(/([\w:]+)="([^"]*)"/g)].map((m) => [m[1].replace(/^\w+:/, ''), m[2]]));
const textOf = (xml) => [...xml.matchAll(/<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/g)].map((m) => unescapeXml(m[1])).join('');
const colIndex = (ref) => { let n = 0; for (const ch of /^[A-Z]+/.exec(ref)[0]) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };

/** Returns { sheetName, rows: string[][] } for the first worksheet. */
export async function readXlsx(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length > LIMIT_BYTES) throw new Error('XLSX_TOO_LARGE');
  const files = await unzip(bytes, (n) => /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/.test(n));
  const wb = files['xl/workbook.xml']; if (!wb) throw new Error('XLSX_NO_WORKBOOK');
  const first = /<(?:\w+:)?sheet\b([^>]*)\/?>/.exec(wb); if (!first) throw new Error('XLSX_NO_SHEET');
  const sa = attrs(first[1]);
  let target = 'worksheets/sheet1.xml';
  const rels = files['xl/_rels/workbook.xml.rels'];
  if (rels && sa.id) for (const m of rels.matchAll(/<Relationship\b([^>]*)\/?>/g)) { const r = attrs(m[1]); if (r.Id === sa.id) target = r.Target.replace(/^\/?xl\//, '').replace(/^\//, ''); }
  const sheet = files['xl/' + target]; if (!sheet) throw new Error('XLSX_NO_SHEET');
  const shared = files['xl/sharedStrings.xml'] ? [...files['xl/sharedStrings.xml'].matchAll(/<(?:\w+:)?si\b[^>]*>([\s\S]*?)<\/(?:\w+:)?si>/g)].map((m) => textOf(m[1].replace(/<(?:\w+:)?rPh\b[\s\S]*?<\/(?:\w+:)?rPh>/g, ''))) : [];
  const rows = [];
  for (const rm of sheet.matchAll(/<(?:\w+:)?row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?row>)/g)) {
    const ra = attrs(rm[1]); const r = ra.r ? Number(ra.r) - 1 : rows.length;
    if (r > 100000) throw new Error('XLSX_TOO_LARGE');
    const cells = [];
    for (const cm of (rm[2] ?? '').matchAll(/<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g)) {
      const a = attrs(cm[1]); const inner = cm[2] ?? '';
      const ci = a.r ? colIndex(a.r) : cells.length;
      if (ci > 200) continue;
      const v = /<(?:\w+:)?v\b[^>]*>([\s\S]*?)<\/(?:\w+:)?v>/.exec(inner)?.[1];
      let val = '';
      if (a.t === 's') val = shared[Number(v)] ?? '';
      else if (a.t === 'inlineStr') val = textOf(inner);
      else if (a.t === 'b') val = v === '1' ? 'TRUE' : 'FALSE';
      else if (a.t === 'e') val = '';
      else val = v != null ? unescapeXml(v) : '';
      cells[ci] = val;
    }
    rows[r] = Array.from(cells, (x) => x ?? '');
  }
  return { sheetName: unescapeXml(sa.name ?? ''), rows: Array.from(rows, (x) => x ?? []) };
}
