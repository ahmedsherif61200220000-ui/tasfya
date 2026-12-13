// App shell: login -> PIN -> screens. Auto-lock after inactivity or when the app goes to the background.
import * as api from './api.js';
import * as store from './store.js';
import * as V from './views.js';
import { importScreen } from './import-view.js';
import { h, toast, showError, field, prefs, dateTimeText } from './ui.js';
import { errorText } from './texts.js';

const view = document.getElementById('view');
const nav = document.getElementById('nav');
const banner = document.getElementById('banner');
const LOCK_AFTER_MS = 5 * 60_000, BG_LOCK_MS = 60_000;

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

const TABS = [['#/', '🏠', 'الرئيسية'], ['#/investors', '👥', 'المستثمرون'], ['#/payments', '💵', 'المدفوعات'], ['#/tasfya', '⚖️', 'التصفية'], ['#/reports', '📊', 'التقارير'], ['#/settings', '⚙️', 'الإعدادات']];
const ROUTES = [
  [/^\/$/, V.home], [/^\/investors$/, V.investors], [/^\/investor\/([\w-]+)$/, V.investor], [/^\/payments$/, V.payments],
  [/^\/tasfya$/, V.tasfya], [/^\/reports$/, V.reports], [/^\/settings$/, V.settings], [/^\/cash$/, V.cash], [/^\/audit$/, V.audit],
  [/^\/import$/, (root, p, q) => importScreen(root, p, q, V.session.today)],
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

function loginScreen() {
  store.lock();
  const user = h('input', { autocomplete: 'username', autocapitalize: 'none' });
  const pass = h('input', { type: 'password', autocomplete: 'current-password' });
  const code = h('input', { class: 'pin', inputmode: 'numeric', maxlength: 6, autocomplete: 'one-time-code' });
  const device = h('input', { value: localStorage.getItem('device-label') ?? '', placeholder: 'مثال: هاتف أحمد', maxlength: 60 });
  const err = h('p', { class: 'error', hidden: true });
  const btn = h('button', { class: 'primary block', type: 'submit' }, 'دخول');
  const form = h('form', { onsubmit: async (e) => {
    e.preventDefault(); err.hidden = true; btn.disabled = true;
    try {
      localStorage.setItem('device-label', device.value);
      const r = await api.login({ username: user.value.trim(), password: pass.value, totp: code.value.trim(), deviceLabel: device.value || 'هاتف' });
      pass.value = '';
      pinSetupScreen(r.proof, r.user);
    } catch (ex) { err.textContent = errorText(ex.code); err.hidden = false; btn.disabled = false; }
  } }, field('اسم المستخدم', user), field('كلمة المرور', pass), field('رمز التحقق', code, 'من تطبيق المصادقة'), field('اسم هذا الجهاز', device), err, h('div', { class: 'actions' }, btn));
  screen(h('h1', { class: 'center' }, 'إدارة الأموال والتصفية'), h('div', { class: 'card' }, form));
}

function pinSetupScreen(proof, user) {
  const p1 = h('input', { class: 'pin', type: 'password', inputmode: 'numeric', maxlength: 12, autocomplete: 'off' });
  const p2 = h('input', { class: 'pin', type: 'password', inputmode: 'numeric', maxlength: 12, autocomplete: 'off' });
  const err = h('p', { class: 'error', hidden: true });
  screen(h('h1', { class: 'center' }, 'اختر رمز PIN'),
    h('div', { class: 'card' }, h('p', { class: 'small' }, 'يُطلب هذا الرمز كلما فتحت التطبيق. بدونه لا يمكن لأي شخص يأخذ الهاتف استخدام الحساب. لا تستخدم تاريخ ميلاد.'),
      h('form', { onsubmit: async (e) => {
        e.preventDefault();
        if (!/^\d{6,12}$/.test(p1.value)) { err.textContent = 'الرمز يجب أن يكون ٦ أرقام على الأقل.'; err.hidden = false; return; }
        if (p1.value !== p2.value) { err.textContent = 'الرمزان غير متطابقين.'; err.hidden = false; return; }
        await store.setupPin(p1.value, proof, user);
        start({ proof, user });
      } }, field('الرمز', p1), field('تأكيد الرمز', p2), err, h('button', { class: 'primary block', type: 'submit' }, 'متابعة'))));
}

async function lockScreen() {
  store.lock();
  const pin = h('input', { class: 'pin', type: 'password', inputmode: 'numeric', maxlength: 12, autocomplete: 'off', 'aria-label': 'رمز PIN' });
  const err = h('p', { class: 'error', hidden: true });
  screen(h('h1', { class: 'center' }, '🔒 أدخل رمز PIN'), h('div', { class: 'card' }, h('form', { onsubmit: async (e) => {
    e.preventDefault(); err.hidden = true;
    try { const s = await store.unlock(pin.value); start(s); }
    catch (ex) {
      pin.value = '';
      if (ex.message === 'WIPED') { toast('تم مسح البيانات المحلية بعد ٥ محاولات خاطئة. سجّل الدخول من جديد.'); loginScreen(); return; }
      err.textContent = `رمز غير صحيح. المحاولات المتبقية: ${await store.pinTriesLeft()}`; err.hidden = false;
    }
  } }, pin, err, h('button', { class: 'primary block', type: 'submit' }, 'فتح')),
  h('button', { class: 'ghost block', onclick: async () => { if (confirm('سيتم مسح البيانات المحلية من هذا الجهاز وستحتاج لتسجيل الدخول بكلمة المرور ورمز التحقق. متابعة؟')) { await store.wipe(); loginScreen(); } } }, 'نسيت الرمز')));
  pin.focus();
}

async function start(s) {
  api.setProof(s.proof);
  V.session.user = s.user;
  lastActive = Date.now();
  try {
    const me = await api.get('/api/auth/me');
    V.session.user = me.user; V.session.today = me.today;
    const st = await api.get('/api/settings');
    Object.assign(prefs, { currency: st.settings.currency ?? prefs.currency, digits: st.settings.digits ?? prefs.digits, companyName: st.settings.companyName ?? '' });
  } catch (e) {
    if (e.code === 'UNAUTHENTICATED') return; // handled by onUnauthorized
    const cached = await store.cachedResponse('/api/auth/me');
    V.session.today = cached?.data.today ?? new Date().toISOString().slice(0, 10);
    if (!cached) showError(e);
  }
  renderBanner();
  route();
}

(async function boot() {
  try { if (await store.hasPin()) lockScreen(); else loginScreen(); }
  catch { view.replaceChildren(h('p', { class: 'error' }, 'المتصفح لا يدعم التخزين الآمن المطلوب (IndexedDB / WebCrypto). استخدم Safari أو Chrome حديث.')); }
})();
