// App shell: login/PIN (setup.js) -> screens (views.js). Auto-lock after inactivity or in the background.
import * as api from './api.js';
import * as store from './store.js';
import * as vault from './vault.js';
import { init, loginScreen, lockScreen } from './setup.js';
import * as V from './views.js';
import { importScreen } from './import-view.js';
import { h, toast, showError, prefs, dateTimeText } from './ui.js';
import { errorText } from './texts.js';

const view = document.getElementById('view');
const nav = document.getElementById('nav');
const banner = document.getElementById('banner');
const LOCK_AFTER_MS = 5 * 60_000, BG_LOCK_MS = 60_000;

// nobody may show this app inside another page (static hosting cannot send the header that forbids it)
if (window.top !== window.self) { document.documentElement.replaceChildren(); throw new Error('FRAMED'); }
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

const TABS = [['#/', '🏠', 'الرئيسية'], ['#/investors', '👥', 'المستثمرون'], ['#/payments', '💵', 'المدفوعات'], ['#/tasfya', '⚖️', 'التصفية'], ['#/reports', '📊', 'التقارير'], ['#/settings', '⚙️', 'الإعدادات']];
const ROUTES = [
  [/^\/$/, V.home], [/^\/investors$/, V.investors], [/^\/investor\/([\w-]+)$/, V.investor], [/^\/payments$/, V.payments],
  [/^\/tasfya$/, V.tasfya], [/^\/reports$/, V.reports], [/^\/settings$/, V.settings], [/^\/cash$/, V.cash], [/^\/audit$/, V.audit],
  [/^\/import$/, (root, p, q) => importScreen(root, p, q, { today: V.session.today, payoutDay: V.session.payoutDay })], [/^\/expenses$/, V.expenses],
  [/^\/receipt\/(\d+)$/, V.receipt], [/^\/statement\/([\w-]+)$/, V.statement], [/^\/closure\/([\w-]*)\/([\w-]+)\/(\d+)$/, V.closureSummary],
];

function renderNav() {
  const cur = '#/' + (location.hash.slice(2).split(/[/?]/)[0] ?? '');
  nav.replaceChildren(...TABS.map(([href, ico, label]) => h('a', { href, 'aria-current': (href === cur || (href === '#/investors' && cur === '#/investor')) ? 'page' : null }, h('span', { class: 'ico', 'aria-hidden': 'true' }, ico), label)));
  nav.hidden = false;
}
function renderBanner() {
  const s = api.state;
  if (!store.isUnlocked()) { banner.hidden = true; return; }
  if (!s.online || s.fromCache) {
    banner.hidden = false; banner.className = 'banner';
    banner.textContent = `غير متصل — تعرض آخر بيانات محفوظة${s.fromCache ? ' (' + dateTimeText(s.fromCache) + ')' : ''}. لا يمكن تأكيد عمليات مالية الآن.`;
  } else banner.hidden = true;
}
api.onState(renderBanner);

async function route() {
  if (!store.isUnlocked()) return;
  const [path, qs = ''] = (location.hash.slice(1) || '/').split('?');
  renderNav();
  for (const [re, fn] of ROUTES) {
    const m = re.exec(path);
    if (m) {
      view.replaceChildren(h('p', { class: 'loading' }, 'جارٍ التحميل…'));
      try { await fn(view, m.slice(1), new URLSearchParams(qs)); }
      catch (e) { view.replaceChildren(h('div', { class: 'card alert' }, h('p', {}, errorText(e.code ?? 'INTERNAL')), h('button', { onclick: route }, 'إعادة المحاولة'))); }
      view.focus({ preventScroll: true }); scrollTo(0, 0);
      return;
    }
  }
  location.hash = '#/';
}
addEventListener('hashchange', route);

// ---------------------------------------------------------------- auto-lock
let lastActive = Date.now(), hiddenAt = null;
for (const ev of ['pointerdown', 'keydown']) addEventListener(ev, () => { lastActive = Date.now(); }, { passive: true });
setInterval(() => { if (store.isUnlocked() && Date.now() - lastActive > LOCK_AFTER_MS) lockScreen(); }, 15_000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) hiddenAt = Date.now();
  else if (hiddenAt && Date.now() - hiddenAt > BG_LOCK_MS && store.isUnlocked()) lockScreen();
});
api.setOnUnauthorized(async () => { await store.wipe(); toast('انتهت الجلسة أو أُلغيت. سجّل الدخول مرة أخرى.'); loginScreen(); });

// ---------------------------------------------------------------- screens
function screen(...children) {
  for (const d of document.querySelectorAll('dialog')) { d.close(); d.remove(); } // nothing stays visible over the lock screen
  document.getElementById('toast').hidden = true;
  nav.hidden = true; banner.hidden = true;
  view.replaceChildren(h('div', { class: 'login' }, ...children));
}

init({ show: screen, finish: start });

async function start(s) {
  api.setToken(s.token);
  if (!vault.hasKey()) await vault.unlock(Uint8Array.from(s.names));
  V.session.user = s.user;
  lastActive = Date.now();
  try {
    const me = await api.get('/api/me');
    V.session.user = me.user; V.session.today = me.today; V.applySettings(me.settings);
    if (!api.state.fromCache && !await store.rememberHead(me.head)) V.session.alarm = true;
  } catch (e) {
    if (e.code === 'UNAUTHENTICATED') return; // handled by onUnauthorized
    V.session.today ??= new Date().toISOString().slice(0, 10);
    showError(e);
  }
  renderBanner();
  route();
}

(async function boot() {
  try { if (await store.hasPin()) lockScreen(); else loginScreen(); }
  catch { view.replaceChildren(h('p', { class: 'error' }, 'المتصفح لا يدعم التخزين الآمن المطلوب (IndexedDB / WebCrypto). استخدم Safari أو Chrome حديث.')); }
})();
