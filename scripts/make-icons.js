// Generates public/icon-192.png and public/icon-512.png without any library:
// green square (full bleed, safe for "maskable"), three white bars and a coin.
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, c]);
}

// shapes in a 0..1 coordinate space; returns true when (x,y) is white
const bars = [[0.22, 0.56, 0.34, 0.78], [0.42, 0.42, 0.54, 0.78], [0.62, 0.30, 0.74, 0.78]];
function white(x, y) {
  for (const [x0, y0, x1, y1] of bars) if (x >= x0 && x <= x1 && y >= y0 && y <= y1) return true;
  const dx = x - 0.34, dy = y - 0.30; const r = Math.hypot(dx, dy);
  return r <= 0.09 && r >= 0.055 || r <= 0.03; // coin ring with a dot
}

function png(size) {
  const S = 4; // supersampling for smooth edges
  const bg = [0x0f, 0x5c, 0x4d], fg = [0xff, 0xff, 0xff];
  const raw = Buffer.alloc(size * (size * 3 + 1));
  for (let py = 0; py < size; py++) {
    raw[py * (size * 3 + 1)] = 0;
    for (let px = 0; px < size; px++) {
      let hits = 0;
      for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) if (white((px + (sx + 0.5) / S) / size, (py + (sy + 0.5) / S) / size)) hits++;
      const a = hits / (S * S); const o = py * (size * 3 + 1) + 1 + px * 3;
      for (let i = 0; i < 3; i++) raw[o + i] = Math.round(bg[i] * (1 - a) + fg[i] * a);
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

for (const size of [192, 512]) writeFileSync(new URL(`../public/icon-${size}.png`, import.meta.url), png(size));
console.log('icons written');
