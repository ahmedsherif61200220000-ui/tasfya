// Set-up and update of the real installation, as a small page on this computer only (http://127.0.0.1).
//   npm run setup
// What it does, after the owner pastes a Supabase access token into the page:
//   1. uploads the server code as the Edge Function "api" (Supabase's official Management API, no tool to install)
//   2. first time only: creates the master secret here, shows it once as the paper recovery code, and continues only
//      after it has been typed back from the paper
//   3. gives the backup token to the private GitHub repository (through the `gh` tool, already signed in)
//   4. stores the master secret in the function's environment, checks that the server answers, publishes the app
// The token, the master secret and the code are kept in memory only: never written to disk, never printed or logged
// (the window shows only the name of each step and its error message).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { deriveKeys } from '../server/crypto.js';
import { secretToCode, codeToSecret } from '../shared/codes.js';

const root = path.resolve(import.meta.dirname, '..');
const CONFIG = JSON.parse(fs.readFileSync(path.join(root, 'deploy/config.json'), 'utf8'));
const SERVER_FILES = ['edge', 'app', 'audit', 'auth', 'backup', 'book', 'crypto', 'db', 'domain', 'driver-postgres'].map((f) => `server/${f}.js`);

/** Everything the function needs, with the same relative paths as in this project. */
export function functionFiles() {
  return ['server/deno.json', ...SERVER_FILES, ...fs.readdirSync(path.join(root, 'shared')).filter((f) => f.endsWith('.js')).map((f) => 'shared/' + f)];
}
const runGh = (args, input) => new Promise((resolve, reject) => {
  const p = spawn('gh', args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let out = '', err = '';
  p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
  p.on('error', reject); p.on('close', (c) => (c ? reject(new Error(err.trim().slice(0, 200) || 'gh ' + c)) : resolve(out.trim())));
  p.stdin.end(input ?? '');
});
class Problem extends Error {} // a message meant for the owner

export function createSetup({ gh = runGh, supabase = 'https://api.supabase.com', functionsUrl = (ref) => `https://${ref}.supabase.co/functions/v1`, wait = 3000, log = () => {} } = {}) {
  const s = { token: null, ref: null, master: null, update: false, code: null, deployed: false };
  const call = async (method, url, body) => {
    const form = body instanceof FormData;
    let r; try { r = await fetch(supabase + url, { method, redirect: 'error', headers: { Authorization: 'Bearer ' + s.token, ...(body && !form ? { 'content-type': 'application/json' } : {}) }, body: form ? body : body && JSON.stringify(body) }); } catch { throw new Problem('لا يمكن الوصول إلى Supabase. راجع الإنترنت ثم حاول مرة أخرى.'); }
    if (r.status === 401) throw new Problem('رمز الوصول غير صحيح أو انتهت مدته.');
    if (r.status === 403) throw new Problem('رمز الوصول لا يملك صلاحية على هذا المشروع.');
    if (!r.ok) throw new Problem(`رفض Supabase الطلب (${r.status}): ${(await r.text()).slice(0, 200)}`);
    return r.status === 204 ? null : r.json().catch(() => null);
  };
  const github = async (args, input) => { try { return await gh(args, input); } catch (e) { throw new Problem('GitHub: ' + e.message); } };
  /** How many accounts exist (null: cannot tell). Only a count is read. */
  const accounts = async () => {
    const run = async (query) => {
      const n = (await call('POST', `/v1/projects/${s.ref}/database/query`, { query, read_only: true }))?.[0]?.n;
      if (!Number.isInteger(n)) throw new Problem('لم نتمكن من معرفة عدد الحسابات. حاول مرة أخرى.'); // never guess "none"
      return n;
    };
    const n = await run("select count(*)::int as n from pg_tables where schemaname = 'tasfya' and tablename = 'users'") ? await run('select count(*)::int as n from tasfya.users') : 0;
    log(`accounts: ${n}`);
    return n;
  };
  /** The function uses the new secret once it accepts the new code (asking for an account that does not exist). */
  const accepts = async (recoveryCode) => {
    let last = '';
    for (let i = 0; i < 20; i++) {
      try {
        const r = await fetch(functionsUrl(s.ref) + '/api/auth/setup', { method: 'POST', headers: { 'content-type': 'application/json', origin: new URL(CONFIG.app).origin }, body: JSON.stringify({ mode: 'reset', recoveryCode, username: 'set-up-check', password: '-' }) });
        last = `${r.status} ${(await r.text()).slice(0, 120)}`; if (last.includes('USER_NOT_FOUND')) return;
      } catch (e) { last = e.message; }
      await new Promise((r) => setTimeout(r, wait));
    }
    throw new Problem('تم الحفظ لكن الخادم لم يقبل الرمز الجديد بعد. اضغط "أكمل التركيب" مرة أخرى بعد دقيقة. ' + last);
  };
  const answers = async () => { // the server is ready when it refuses an unknown session, which needs the database
    let last = '';
    for (let i = 0; i < 20; i++) {
      try { const r = await fetch(functionsUrl(s.ref) + '/api/me', { headers: { 'x-session': 'set-up-check'.padEnd(43, '0') } }); last = `${r.status} ${(await r.text()).slice(0, 120)}`; if (r.status === 401 && last.includes('UNAUTHENTICATED')) return; } catch (e) { last = e.message; }
      await new Promise((r) => setTimeout(r, wait));
    }
    throw new Problem('تم الرفع لكن الخادم لا يجيب كما ينبغي: ' + last);
  };
  return {
    async connect({ token }) {
      s.token = String(token ?? '').trim();
      if (!/^sbp_\w{20,}$/.test(s.token)) throw new Problem('رمز الوصول يبدأ بـ sbp_. انسخه كاملاً.');
      await github(['auth', 'status']);
      const projects = await call('GET', '/v1/projects');
      return { projects: projects.map((p) => ({ ref: p.ref ?? p.id, name: p.name, region: p.region, status: p.status })) };
    },
    async deploy({ ref, existing, renew }) {
      if (!/^[a-z0-9]{10,40}$/.test(ref ?? '')) throw new Problem('اختر المشروع أولاً.');
      const p = (await call('GET', '/v1/projects')).find((x) => (x.ref ?? x.id) === ref);
      if (!p) throw new Problem('المشروع غير موجود.');
      if (['INACTIVE', 'PAUSING', 'PAUSE_FAILED'].includes(p.status)) throw new Problem('المشروع متوقف. افتحه من موقع Supabase، واضغط Resume project، وانتظر حتى يعمل (بضع دقائق)، ثم اضغط "رفع الخادم" مرة أخرى.');
      if (p.status !== 'ACTIVE_HEALTHY') throw new Problem(`المشروع لم يجهز بعد (${p.status}). انتظر دقيقتين ثم اضغط "رفع الخادم" مرة أخرى.`);
      s.ref = ref;
      s.update = (await call('GET', `/v1/projects/${ref}/secrets`)).some((x) => x.name === 'TASFYA_MASTER');
      const form = new FormData();
      form.append('metadata', JSON.stringify({ name: 'api', entrypoint_path: 'server/edge.js', import_map_path: 'server/deno.json', verify_jwt: false }));
      for (const f of functionFiles()) form.append('file', new Blob([fs.readFileSync(path.join(root, f))]), f);
      await call('POST', `/v1/projects/${ref}/functions/deploy?slug=api`, form);
      s.deployed = true;
      if (s.update && renew === true) { // the paper was lost before the first account: nothing depends on the old code yet
        if (await accounts()) throw new Problem('توجد حسابات على هذا المشروع، فلا يمكن تغيير رمز الاسترداد. استخدم الرمز المكتوب على الورقة.');
        s.update = false;
      } else if (s.update && !(await accounts())) return { noAccounts: true };
      if (s.update) { await answers(); await publish(); return { done: true, update: true, app: CONFIG.app }; }
      // a replacement for a lost project: the old paper code must stay in use, or the old backups could not be opened
      if ((s.existing = existing === true)) return { existing: true };
      s.master ??= crypto.randomBytes(20); // kept if the page asks again: the code already on paper stays valid
      return { code: (s.code ??= await secretToCode(new Uint8Array(s.master), 'recovery')) };
    },
    async install({ typed }) {
      if (!s.deployed || s.update || !(s.master || s.existing)) throw new Problem('ابدأ من الخطوة الأولى.');
      let bytes = null; try { bytes = await codeToSecret(typed, 'recovery'); } catch { /* below */ }
      if (s.existing) { if (!bytes) throw new Problem('الرمز غير صحيح. راجعه من الورقة حرفاً حرفاً.'); s.master = Buffer.from(bytes); } else if (!bytes || !crypto.timingSafeEqual(Buffer.from(bytes), s.master)) throw new Problem('ما كتبته لا يطابق الرمز الظاهر. راجع الورقة حرفاً حرفاً.');
      const api = functionsUrl(s.ref);
      await github(['secret', 'set', 'BACKUP_TOKEN', '--repo', CONFIG.backupRepo], deriveKeys(s.master).backupToken);
      await github(['variable', 'set', 'API_URL', '--repo', CONFIG.backupRepo, '--body', api]);
      await github(['variable', 'set', 'API_URL', '--repo', CONFIG.repo, '--body', api]);
      await call('POST', `/v1/projects/${s.ref}/secrets`, [{ name: 'TASFYA_MASTER', value: s.master.toString('hex') }, { name: 'TASFYA_ORIGIN', value: new URL(CONFIG.app).origin }]);
      await answers();
      await accepts(await secretToCode(new Uint8Array(s.master), 'recovery'));
      await publish();
      s.master = s.code = s.token = null;
      return { done: true, app: CONFIG.app };
    },
  };
  async function publish() {
    try { await gh(['api', '-X', 'POST', `repos/${CONFIG.repo}/pages`, '-f', 'build_type=workflow']); } catch (e) { if (!/409|already/i.test(e.message)) throw new Problem('GitHub: ' + e.message); }
    await github(['workflow', 'run', 'pages.yml', '--repo', CONFIG.repo]);
  }
}

// ---------------------------------------------------------------- the page
const page = (nonce) => `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>تركيب برنامج التصفية</title><link rel="stylesheet" href="styles.css"></head>
<body><main class="login"><h1 class="center">تركيب برنامج التصفية</h1>
<section class="card" id="s1"><h2>١. رمز الوصول من Supabase</h2>
<p class="small">افتح <a href="https://supabase.com/dashboard/account/tokens" target="_blank" rel="noreferrer">صفحة رموز الوصول</a>، واضغط Generate new token، واختر أقصر مدة متاحة، ثم انسخه هنا. لا يُحفظ على الجهاز، وتقدر تمسحه من نفس الصفحة بعد ما نخلص.</p>
<label for="token">رمز الوصول</label><input id="token" type="password" class="num" autocomplete="off"><p class="error" hidden></p><div class="actions"><button class="primary block" id="b1">متابعة</button></div></section>
<section class="card" id="s2" hidden><h2>٢. المشروع</h2><p class="small">يُرفع الخادم إلى هذا المشروع. قد يستغرق دقيقة.</p><label for="ref">المشروع</label><select id="ref"></select><p class="error" hidden></p><div class="actions"><button class="primary block" id="b2">رفع الخادم</button></div></section>
<section class="card" id="s3" hidden><h2>٣. رمز الاسترداد</h2><div id="fresh"><p><strong>البرنامج عمل لك هذا الرمز. انقله بالقلم على ورقتين، واحفظ كل ورقة في مكان مختلف:</strong></p><p class="num code center" id="code"></p>
<p class="small">يظهر هذه المرة فقط. به تُنشأ الحسابات، وتُفتح النسخ الاحتياطية، ويُستعاد الدخول لو ضاع الهاتف. لا تصوّره ولا ترسله لأحد.</p></div>
<div id="old" hidden><p>اكتب رمز الاسترداد القديم من الورقة التي كتبتها عند أول تركيب. بدونه لا تُفتح النسخ الاحتياطية القديمة.</p></div>
<label for="typed">اكتب الرمز هنا للتأكد من أنك نقلته صحيحاً</label><textarea id="typed" class="num code" rows="2" autocomplete="off" spellcheck="false"></textarea><p class="error" hidden></p><div class="actions"><button class="primary block" id="b3">أكمل التركيب</button></div><p class="small"><button type="button" class="ghost small" id="swap"></button></p></section>
<section class="card" id="s5" hidden><h2>البرنامج مركّب، ولا توجد حسابات بعد</h2><p>لو رمز الاسترداد مكتوب عندك على الورقة: لا تضغط شيئاً هنا، وأنشئ حسابك من التطبيق.</p><p>لو ضاع الرمز أو لا يعمل، نعمل رمزاً جديداً بدلاً منه:</p><div class="actions"><button class="primary block" id="again">اعمل لي رمزاً جديداً</button></div></section>
<section class="card good" id="s4" hidden><h2>✓ تم</h2><p id="donetext"></p><p>افتح هذا العنوان على الهاتف بعد دقيقتين أو ثلاث:</p><p class="num code center" id="app"></p><p class="small">يمكنك الآن غلق هذه الصفحة.</p></section>
</main><script nonce="${nonce}">
const $ = (i) => document.getElementById(i);
async function step(n, body, next) {
  const box = $('s' + n), btn = $('b' + n), err = box.querySelector('.error'), label = btn.textContent;
  err.hidden = true; btn.disabled = true; btn.textContent = 'انتظر…';
  try {
    const r = await fetch(['', 'connect', 'deploy', 'install'][n], { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json(); if (!r.ok) throw new Error(d.error);
    box.hidden = true; next(d);
  } catch (e) { err.textContent = e.message; err.hidden = false; }
  btn.disabled = false; btn.textContent = label;
}
const done = (d) => { $('code').textContent = $('typed').value = ''; $('donetext').textContent = d.update ? 'تم تحديث الخادم. البيانات ورمز الاسترداد كما هي.' : 'الخادم يعمل، والنسخ الليلي جاهز، والتطبيق يُنشر الآن.'; $('app').textContent = d.app; $('s4').hidden = false; };
$('b1').onclick = () => step(1, { token: $('token').value }, (d) => { $('token').value = ''; $('ref').replaceChildren(...d.projects.map((p) => new Option(p.name + ' (' + p.region + ')', p.ref))); $('s2').hidden = false; });
$('b2').onclick = () => deploy(false);
// Only for replacing a lost project: the code of the first installation is typed in instead of a new one.
let old = false;
function deploy(existing, renew) {
  step(2, { ref: $('ref').value, existing, renew }, (d) => {
    if (d.done) return done(d);
    if (d.noAccounts) { $('s5').hidden = false; return; }
    old = !!d.existing; $('fresh').hidden = old; $('old').hidden = !old; $('code').textContent = d.code ?? ''; $('typed').value = '';
    $('swap').textContent = old ? 'ليس عندي رمز قديم، اعمل لي رمزاً جديداً' : 'حالة نادرة: أستبدل مشروعاً ضاع وعندي رمزه القديم';
    $('s3').hidden = false;
  });
}
$('swap').onclick = () => { const to = !old; $('s3').hidden = true; $('s2').hidden = false; deploy(to); };
$('again').onclick = () => { $('s5').hidden = true; $('s2').hidden = false; deploy(false, true); };
$('typed').onpaste = (e) => { e.preventDefault(); const err = $('s3').querySelector('.error'); err.textContent = 'اكتبه بيدك من الورقة، حتى نتأكد أنه مكتوب صحيحاً.'; err.hidden = false; };
$('b3').onclick = () => step(3, { typed: $('typed').value }, done);
</script></body></html>`;

/** Serves the page under an unguessable path; other web pages and other computers cannot reach the actions. */
export function serve(setup, { port = 0, log = () => {} } = {}) {
  const secret = crypto.randomBytes(18).toString('base64url'), nonce = crypto.randomBytes(12).toString('base64');
  const server = http.createServer(async (req, res) => {
    const self = `127.0.0.1:${server.address().port}`;
    const reply = (status, type, body) => { res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': `default-src 'none'; style-src 'self'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'` }); res.end(body); };
    if (req.headers.host !== self || !req.url.startsWith(`/${secret}/`)) return reply(404, 'text/plain', '');
    const name = req.url.slice(secret.length + 2);
    if (req.method === 'GET' && name === '') return reply(200, 'text/html; charset=utf-8', page(nonce));
    if (req.method === 'GET' && name === 'styles.css') return reply(200, 'text/css; charset=utf-8', fs.readFileSync(path.join(root, 'public/styles.css')));
    if (req.method !== 'POST' || !['connect', 'deploy', 'install'].includes(name) || req.headers.origin !== `http://${self}`) return reply(404, 'text/plain', '');
    try {
      let body = ''; for await (const c of req) { body += c; if (body.length > 4096) throw new Problem('طلب كبير.'); }
      log(name + ': started');
      const result = await setup[name](JSON.parse(body));
      log(name + ': ok' + (result.done ? ', finished' : result.noAccounts ? ', no accounts yet' : '')); // never the result itself: it can hold the code
      reply(200, 'application/json', JSON.stringify(result));
    } catch (e) {
      const error = e instanceof Problem ? e.message : 'خطأ غير متوقع: ' + String(e.message).slice(0, 120);
      log(name + ': ' + error); reply(400, 'application/json', JSON.stringify({ error }));
    }
  });
  return new Promise((r) => server.listen(port, '127.0.0.1', () => r({ server, url: `http://127.0.0.1:${server.address().port}/${secret}/` })));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const log = (t) => console.log(new Date().toISOString().slice(11, 19), t);
  const { server, url } = await serve(createSetup({ log }), { log });
  console.log('The set-up page opens in your browser. Keep this window open until it says it is finished (Ctrl+C to stop).');
  spawn('explorer.exe', [url], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
  console.log('If it does not open, copy this address into your browser:\n' + url);
  setTimeout(() => { server.close(); server.closeAllConnections(); process.exit(0); }, 3 * 60 * 60e3).unref();
}
