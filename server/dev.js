// Local demo: the app and its API on this computer, with a real Postgres inside Node and fictitious data.
//   npm start                    -> http://localhost:8090 (data and demo credentials in data-demo-v6/, never in git)
//   npm start -- --empty         -> a new, empty installation in data-demo-empty/ (to try the set-up screens)
// Not for real data: the real installation runs on Supabase (docs/DEPLOY_AR.md).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { openPglite } from './driver-pglite.js';
import { createApp } from './app.js';
import { deriveKeys } from './crypto.js';
import { secretToCode } from '../shared/codes.js';
import { seed } from '../scripts/demo-seed.js';

const root = path.resolve(import.meta.dirname, '..');
const empty = process.argv.includes('--empty');
const port = Number(process.env.PORT ?? 8090);
const dir = path.join(root, empty ? 'data-demo-empty' : 'data-demo-v6');
fs.mkdirSync(dir, { recursive: true });
const keyFile = path.join(dir, 'recovery-code-demo.json');
if (!fs.existsSync(keyFile)) { const m = crypto.randomBytes(20); fs.writeFileSync(keyFile, JSON.stringify({ note: 'DEMO ONLY', master: m.toString('hex'), recoveryCode: await secretToCode(new Uint8Array(m), 'recovery') }, null, 2)); }
const { master, recoveryCode } = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
const driver = await openPglite(path.join(dir, 'pg'));
const keys = deriveKeys(Buffer.from(master, 'hex'));
const origins = ['localhost', '127.0.0.1'].map((h) => `http://${h}:${port}`);
const app = createApp({ driver, keys, allowedOrigins: origins });
const credentials = path.join(dir, 'DEMO_CREDENTIALS.json');
if (!empty && !fs.existsSync(credentials)) {
  console.log('Creating fictitious data…');
  fs.writeFileSync(credentials, JSON.stringify(await seed({ driver, keys, recoveryCode, createApp }), null, 2));
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
/** Files from dist/ (the published build) with --dist, else straight from public/ and shared/. */
function staticFile(p) {
  const rel = decodeURIComponent(p === '/' ? '/index.html' : p);
  const base = process.argv.includes('--dist') ? path.join(root, 'dist') : rel.startsWith('/shared/') ? root : path.join(root, 'public');
  const file = path.resolve(base, '.' + rel);
  return file.startsWith(base + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile() ? file : null;
}
http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, origins[0]);
    if (url.pathname.startsWith('/api/')) {
      const r = await app(new Request(url, { method: req.method, headers: Object.entries(req.headers).filter(([k]) => k !== 'connection').map(([k, v]) => [k, String(v)]), ...(req.method === 'GET' || req.method === 'HEAD' ? {} : { body: req, duplex: 'half' }) }));
      res.writeHead(r.status, Object.fromEntries(r.headers)); return res.end(Buffer.from(await r.arrayBuffer()));
    }
    const file = staticFile(url.pathname);
    if (!file) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' }); res.end(fs.readFileSync(file));
  } catch (e) { console.error(e.message); res.writeHead(400); res.end(); }
}).listen(port, '127.0.0.1', () => console.log(`http://localhost:${port}${empty ? ' (empty installation)' : ''}`));
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, async () => { await driver.close(); process.exit(0); });
