// Builds the published app into dist/: public/ + shared/, with the API address filled in.
//   API_URL=https://<project>.supabase.co/functions/v1 node scripts/build.js
// The result contains no data and no secret: the address of the API is not secret, the login is.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const root = path.resolve(import.meta.dirname, '..'), dist = path.join(root, 'dist');
const api = process.env.API_URL ?? '';
if (!/^https:\/\/[a-z0-9]{10,40}\.supabase\.co\/functions\/v1$/.test(api) && !process.argv.includes('--local')) throw new Error('API_URL is missing or wrong');
fs.rmSync(dist, { recursive: true, force: true });
fs.cpSync(path.join(root, 'public'), dist, { recursive: true });
fs.cpSync(path.join(root, 'shared'), path.join(dist, 'shared'), { recursive: true });
const edit = (file, from, to) => {
  const p = path.join(dist, file), s = fs.readFileSync(p, 'utf8');
  if (s.split(from).length !== 2) throw new Error(`${file}: "${from}" must appear exactly once`);
  fs.writeFileSync(p, s.replace(from, () => to));
};
if (api) { edit('js/config.js', "API = ''", `API = '${api}'`); edit('index.html', "connect-src 'self'", `connect-src 'self' ${new URL(api).origin}`); }

const files = fs.readdirSync(dist, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(dist, path.join(e.parentPath, e.name)).replaceAll('\\', '/')).sort();
// every script must be in the offline shell, or the app would not open without internet
const shell = new Function(fs.readFileSync(path.join(dist, 'sw.js'), 'utf8').match(/const SHELL = [\s\S]*?;\n/)[0] + 'return SHELL;')();
const missing = files.filter((f) => f.endsWith('.js') && f !== 'sw.js' && !shell.includes(f)), extra = shell.filter((f) => f !== './' && !files.includes(f));
if (missing.length || extra.length) throw new Error(`sw.js: missing ${missing} / not found ${extra}`);
const hash = crypto.createHash('sha256');
for (const f of files) hash.update(f).update(fs.readFileSync(path.join(dist, f)));
edit('sw.js', "'shell-dev'", `'shell-${hash.digest('hex').slice(0, 12)}'`);
fs.writeFileSync(path.join(dist, '.nojekyll'), '');
console.log(`dist/: ${files.length} files`);
