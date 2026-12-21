// The set-up page from start to end, against stand-ins for Supabase's Management API and for the `gh` tool; the
// "deployed" function is the real entry point (server/edge.js) on a real Postgres, reached over HTTP.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createSetup, serve, functionFiles } from '../scripts/setup.js';
import { codeToSecret } from '../shared/codes.js';
import { deriveKeys } from '../server/crypto.js';
import { bridgeUrl } from './pg-bridge.js';
import postgres from 'postgres';

const listen = (fn) => new Promise((r) => { const s = http.createServer(fn).listen(0, '127.0.0.1', () => { s.unref(); r(`http://127.0.0.1:${s.address().port}`); }); });
const bodyOf = async (req) => { const c = []; for await (const x of req) c.push(x); return Buffer.concat(c); };
const TOKEN = 'sbp_' + 'a'.repeat(40), REF = 'abcdefghijklmnopqrst', ORIGIN = 'https://ahmedsherif61200220000-ui.github.io';

test('the uploaded function contains every file it imports, and nothing else from the project', () => {
  const files = functionFiles(), map = JSON.parse(fs.readFileSync('server/deno.json', 'utf8')).imports;
  for (const f of files.filter((x) => x.endsWith('.js'))) {
    for (const [, spec] of fs.readFileSync(f, 'utf8').matchAll(/^(?:import|export)\b[^'"]*?from '([^']+)'/gms)) {
      if (spec.startsWith('node:') || map[spec]) continue;
      const target = path.posix.join(path.posix.dirname(f), spec);
      assert.ok(files.includes(target), `${f} imports ${target}`);
    }
  }
  assert.equal(map.postgres, 'npm:postgres@' + JSON.parse(fs.readFileSync('package.json', 'utf8')).devDependencies.postgres, 'same version as tested');
  assert.ok(!files.some((f) => /dev|pglite|seed|test/.test(f)));
});

test('first set-up, then an update: the code must come back from the paper, secrets go only where they belong', async () => {
  const env = { SUPABASE_DB_URL: await bridgeUrl() }, gh = [], secrets = [], printed = []; let uploaded = null, queryAnswer = null, status = 'INACTIVE';
  const sql = postgres(env.SUPABASE_DB_URL, { max: 1, prepare: false, idle_timeout: 1 });
  globalThis.Deno = { env: { get: (n) => env[n] }, serve() {} };
  const { handler } = await import('../server/edge.js');
  const fnUrl = await listen(async (req, res) => {
    const r = await handler(new Request('http://edge.test' + req.url, { method: req.method, headers: req.headers, body: req.method === 'GET' ? undefined : await bodyOf(req) }));
    res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer()));
  });
  const supabase = await listen(async (req, res) => {
    const send = (s, v) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    if (req.headers.authorization !== 'Bearer ' + TOKEN) return send(401, {});
    const body = await bodyOf(req);
    if (req.url === '/v1/projects') return send(200, [{ id: REF, name: 'tasfya', region: 'eu-central-1', status }]);
    if (req.url === `/v1/projects/${REF}/secrets` && req.method === 'GET') return send(200, secrets.map((x) => ({ name: x.name, value: 'digest' })));
    if (req.url === `/v1/projects/${REF}/secrets`) { for (const x of JSON.parse(body)) { secrets.push(x); env[x.name] = x.value; } return send(201, null); }
    if (req.url === `/v1/projects/${REF}/database/query`) {
      const { query, read_only: ro } = JSON.parse(body); assert.equal(ro, true);
      return send(201, queryAnswer ?? await sql.unsafe(query));
    }
    if (req.url === `/v1/projects/${REF}/functions/deploy?slug=api`) {
      const form = await new Response(body, { headers: { 'content-type': req.headers['content-type'] } }).formData();
      uploaded = { meta: JSON.parse(form.get('metadata')), files: form.getAll('file').map((f) => f.name) }; return send(201, {});
    }
    return send(404, {});
  });
  const options = { supabase, functionsUrl: () => fnUrl, wait: 20, gh: async (args, input) => { gh.push([args.join(' '), input]); return ''; } };
  const { server, url } = await serve(createSetup(options), { log: (t) => printed.push(t) }); server.unref();
  const origin = new URL(url).origin;
  const post = async (name, body, headers = { origin }) => { const r = await fetch(url + name, { method: 'POST', headers, body: JSON.stringify(body) }); return { status: r.status, text: await r.text(), get data() { return JSON.parse(this.text); } }; };

  // only this page can act: no unguessable path, another origin or no origin -> nothing
  assert.equal((await fetch(origin + '/')).status, 404);
  assert.equal((await post('connect', { token: TOKEN }, { origin: 'https://evil.example' })).status, 404);
  assert.equal((await post('connect', { token: TOKEN }, {})).status, 404);
  const html = await fetch(url); assert.equal(html.status, 200);
  assert.match(html.headers.get('content-security-policy'), /default-src 'none'/);

  assert.equal((await post('connect', { token: 'wrong' })).status, 400);
  assert.match((await post('connect', { token: 'sbp_' + 'b'.repeat(40) })).data.error, /غير صحيح/);
  assert.deepEqual((await post('connect', { token: TOKEN })).data.projects.map((p) => p.ref), [REF]);
  assert.match((await post('deploy', { ref: REF })).data.error, /Resume project/);
  status = 'COMING_UP'; assert.match((await post('deploy', { ref: REF })).data.error, /COMING_UP/);
  assert.equal(uploaded, null); status = 'ACTIVE_HEALTHY';
  let { code } = (await post('deploy', { ref: REF })).data;
  assert.deepEqual(uploaded.meta, { name: 'api', entrypoint_path: 'server/edge.js', import_map_path: 'server/deno.json', verify_jwt: false });
  assert.deepEqual(uploaded.files.sort(), functionFiles().sort());
  assert.equal((await fetch(fnUrl + '/api/me')).status, 503, 'without its secret the function refuses everything');
  assert.equal((await post('deploy', { ref: REF })).data.code, code, 'repeating the step keeps the code already on paper');

  assert.match((await post('install', { typed: code.replace(/^..../, 'AAAA') })).data.error, /لا يطابق/);
  assert.equal(secrets.length, 0, 'nothing is stored before the code is confirmed');
  const done = await post('install', { typed: code.toLowerCase().replaceAll('-', ' ') });
  assert.equal(done.status, 200, done.text);
  assert.equal(done.data.app, ORIGIN + '/tasfya/');

  // the paper is lost before the first account exists: a new code replaces the old one, which stops working
  const tryCode = async (recoveryCode) => (await (await fetch(fnUrl + '/api/auth/setup', { method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN }, body: JSON.stringify({ mode: 'reset', recoveryCode, username: 'nobody', password: 'x' }) })).json()).error;
  const lost = code; assert.equal(await tryCode(lost), 'USER_NOT_FOUND', 'right code, no such account');
  assert.equal((await post('connect', { token: TOKEN })).status, 200);
  for (const odd of [[], {}, [{ n: '0' }]]) { queryAnswer = odd; assert.equal((await post('deploy', { ref: REF, renew: true })).status, 400, 'an unclear answer is never read as "no accounts"'); }
  queryAnswer = null;
  assert.deepEqual((await post('deploy', { ref: REF })).data, { noAccounts: true });
  code = (await post('deploy', { ref: REF, renew: true })).data.code; assert.notEqual(code, lost);
  assert.equal((await post('install', { typed: code })).status, 200);
  assert.deepEqual([await tryCode(lost), await tryCode(code)], ['RECOVERY_CODE_WRONG', 'USER_NOT_FOUND']);
  secrets.splice(0, 2); gh.splice(0, gh.findLastIndex(([a]) => a.startsWith('secret')));

  const master = Buffer.from(await codeToSecret(code, 'recovery'));
  assert.deepEqual(secrets, [{ name: 'TASFYA_MASTER', value: master.toString('hex') }, { name: 'TASFYA_ORIGIN', value: ORIGIN }]);
  const token = deriveKeys(master).backupToken;
  assert.deepEqual(gh.filter(([a]) => a.startsWith('secret')), [['secret set BACKUP_TOKEN --repo ahmedsherif61200220000-ui/tasfya-backups', token]], 'the token goes through stdin, not the command line');
  assert.ok(!gh.some(([a]) => a.includes(token) || a.includes(master.toString('hex'))));

  for (const secret of [TOKEN, code, master.toString('hex'), token]) assert.ok(!printed.join('\n').includes(secret), 'the window never shows a secret');
  assert.ok(printed.includes('install: ok, finished') && printed.some((t) => /Resume project/.test(t)));

  // the installed server works: the paper code creates the first admin, only the app's own site may call it
  const headers = { 'content-type': 'application/json', origin: ORIGIN };
  const body = JSON.stringify({ mode: 'create', recoveryCode: code, username: 'admin', displayName: 'Admin', role: 'admin', password: 'a long test password' });
  assert.equal((await fetch(fnUrl + '/api/auth/setup', { method: 'POST', headers: { ...headers, origin: 'https://evil.example' }, body })).status, 403);
  const made = await fetch(fnUrl + '/api/auth/setup', { method: 'POST', headers, body });
  assert.equal(made.status, 200, await made.clone().text()); assert.equal(made.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal((await fetch(fnUrl + '/functions/v1/api/me')).status, 401, 'the full public path is understood too');
  const backup = await fetch(fnUrl + '/api/backup/nightly', { headers: { 'x-backup-token': token } });
  assert.equal(backup.status, 200); assert.match(backup.headers.get('x-backup-sha256'), /^[0-9a-f]{64}$/);

  // later: the same page only updates the code, and never creates or shows a code again
  const again = createSetup(options); await again.connect({ token: TOKEN });
  assert.deepEqual(await again.deploy({ ref: REF }), { done: true, update: true, app: ORIGIN + '/tasfya/' });
  await assert.rejects(again.deploy({ ref: REF, renew: true }), /توجد حسابات/, 'with accounts the code cannot be replaced');
  assert.equal(secrets.length, 2);

  // a lost project: a new one takes the old paper code, so the old backups still open there
  secrets.length = 0; const rescue = createSetup(options); await rescue.connect({ token: TOKEN });
  assert.deepEqual(await rescue.deploy({ ref: REF, existing: true }), { existing: true }, 'no new code is shown');
  await assert.rejects(rescue.install({ typed: code.slice(0, -1) + (code.endsWith('A') ? 'B' : 'A') }), /غير صحيح/);
  await rescue.install({ typed: code });
  assert.equal(secrets[0].value, master.toString('hex'));
  server.close();
});
