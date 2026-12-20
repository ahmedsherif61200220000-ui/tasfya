// Screens before the app opens: login, account set-up with the paper recovery code, restoring a backup, the names
// code, and the PIN. Each screen ends by calling the next one; finish(session) hands over to the app.
import * as api from './api.js';
import * as store from './store.js';
import * as vault from './vault.js';
import { h, toast, field, digitsInput, totpInput } from './ui.js';
import { errorText, codeText, clockText } from './texts.js';
import { secretToCode, codeToSecret, codeProblem, cleanCode, SECRET_BYTES } from '../shared/codes.js';

let show, finish; // given by app.js
export function init(o) { show = o.show; finish = o.finish; }

const TITLE = 'إدارة الأموال والتصفية';
const ltr = (attrs) => h('input', { class: 'num', autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false', autocomplete: 'off', ...attrs });
const codeBox = (label) => h('textarea', { class: 'num code', rows: 2, maxlength: 80, autocapitalize: 'characters', autocomplete: 'off', autocorrect: 'off', spellcheck: 'false', 'data-form-type': 'other', 'aria-label': label }); // no keyboard suggestions or autofill over the box
const link = (text, onclick) => h('button', { type: 'button', class: 'ghost block', onclick }, text);

/** A form that shows its own errors and cannot be sent twice. */
function form(fields, label, onsubmit) {
  const err = h('p', { class: 'error', hidden: true, role: 'alert' });
  const btn = h('button', { class: 'primary block', type: 'submit' }, label);
  return h('form', { onsubmit: async (e) => {
    e.preventDefault(); err.hidden = true; btn.disabled = true;
    try { await onsubmit(); } catch (ex) { err.textContent = ex.text ?? errorText(ex.code ?? 'INTERNAL'); err.hidden = false; btn.disabled = false; }
  } }, fields, err, h('div', { class: 'actions' }, btn));
}
const problem = (text) => Object.assign(new Error(text), { text });
/** The typed paper code, or an explanation of what is wrong with it; a slip is found here, before the server counts it. */
async function typedCode(box, kind) {
  const p = await codeProblem(box.value, kind);
  if (p) throw problem(codeText(p, kind));
  return cleanCode(box.value);
}

/** Compares this device's clock with the web server's, and shows a warning on the screen if it is wrong. */
function clockWarning() {
  const card = h('div', { class: 'card warn', role: 'alert', hidden: true });
  (async () => {
    const before = Date.now(), r = await fetch('manifest.webmanifest', { method: 'HEAD', cache: 'no-store' });
    const text = clockText((before + Date.now()) / 2 - Date.parse(r.headers.get('date'))); // NaN without the header: no warning
    if (text) { card.textContent = text; card.hidden = false; }
  })().catch(() => {}); // offline: nothing to compare with
  return card;
}

// ---------------------------------------------------------------- login
export function loginScreen() {
  store.lock(); vault.lock(); api.setToken(null);
  const user = ltr({ autocomplete: 'username' });
  const pass = h('input', { type: 'password', autocomplete: 'current-password' });
  const code = totpInput();
  const device = h('input', { value: localStorage.getItem('device-label') ?? '', placeholder: 'مثال: هاتف أحمد', maxlength: 60 });
  show(h('h1', { class: 'center' }, TITLE), clockWarning(), h('div', { class: 'card' }, form(
    [field('اسم المستخدم', user), field('كلمة المرور', pass), field('رمز التحقق', code, 'من تطبيق المصادقة'), field('اسم هذا الجهاز', device)], 'دخول', async () => {
      if (code.value.length !== 6) throw problem(errorText('TOTP_LENGTH')); // not sent: it would count as a wrong attempt
      localStorage.setItem('device-label', device.value);
      const r = await api.login({ username: user.value.trim(), password: pass.value, totp: code.value.trim(), deviceLabel: device.value || 'هاتف' });
      pass.value = '';
      api.setToken(r.token);
      await namesScreen({ token: r.token, user: r.user });
    })),
  link('أول مرة، أو نسيت كلمة المرور', () => accountScreen('create')));
}

// ---------------------------------------------------------------- accounts
function accountScreen(mode) {
  const code = codeBox('رمز الاسترداد');
  const user = ltr({ maxlength: 32, placeholder: 'ahmed', autocomplete: 'username' });
  const name = h('input', { maxlength: 60, placeholder: 'أحمد' });
  const p1 = h('input', { type: 'password', autocomplete: 'new-password' }), p2 = h('input', { type: 'password', autocomplete: 'new-password' });
  const create = mode === 'create';
  show(h('h1', { class: 'center' }, create ? 'إنشاء حساب مسؤول' : 'استرداد حساب'),
    h('div', { class: 'chips' }, [['create', 'حساب جديد'], ['reset', 'نسيت كلمة المرور']].map(([m, l]) => h('button', { type: 'button', 'aria-pressed': String(m === mode), onclick: () => accountScreen(m) }, l))),
    h('div', { class: 'card' },
      h('p', { class: 'small' }, create ? 'تحتاج إلى رمز الاسترداد المكتوب على الورقة، وإلى تطبيق مصادقة على الهاتف (مثل Google Authenticator).' : 'سيُلغى رمز التحقق القديم ويخرج الحساب من كل الأجهزة. استخدمه أيضاً إذا ضاع الهاتف أو تطبيق المصادقة.'),
      form([field('رمز الاسترداد', code, 'من الورقة'), field('اسم المستخدم', user, 'حروف إنجليزية صغيرة أو أرقام'), create ? field('الاسم الظاهر', name) : null,
        field('كلمة مرور جديدة', p1, '١٠ أحرف على الأقل'), field('تأكيد كلمة المرور', p2)], create ? 'إنشاء الحساب' : 'إعادة الضبط', async () => {
        if (p1.value !== p2.value) throw problem('كلمتا المرور غير متطابقتين.');
        const r = await api.post('/api/auth/setup', { mode, recoveryCode: await typedCode(code, 'recovery'), username: user.value, displayName: name.value, role: 'admin', password: p1.value });
        code.value = p1.value = p2.value = '';
        totpScreen(r);
      })),
    link('رجوع لتسجيل الدخول', loginScreen),
    link('استرجاع نسخة احتياطية على مشروع فاضي', restoreScreen));
}
function totpScreen(r) {
  const key = r.totpKey.match(/.{4}/g).join(' ');
  show(h('h1', { class: 'center' }, 'اربط تطبيق المصادقة'), clockWarning(), h('div', { class: 'card' },
    h('p', {}, 'الحساب ', h('strong', { class: 'num' }, r.username), ' جاهز. أضف هذا المفتاح إلى تطبيق المصادقة الآن، فلن يظهر مرة أخرى:'),
    h('p', { class: 'num code center' }, key),
    h('div', { class: 'actions' },
      h('a', { class: 'btn block', href: r.totpUri }, 'فتح في تطبيق المصادقة'),
      h('button', { class: 'block', onclick: async () => { await navigator.clipboard.writeText(r.totpKey); toast('تم نسخ المفتاح.'); setTimeout(() => navigator.clipboard.writeText('').catch(() => {}), 60_000); } }, 'نسخ المفتاح')),
    h('p', { class: 'small muted' }, 'في التطبيق: إضافة حساب ← إدخال مفتاح الإعداد ← نوع المفتاح: حسب الوقت. لا تلتقط صورة للشاشة.'),
    h('button', { class: 'primary block', onclick: loginScreen }, 'أضفته، سجّل الدخول')));
}
function restoreScreen() {
  const code = codeBox('رمز الاسترداد');
  const file = h('input', { type: 'file' });
  show(h('h1', { class: 'center' }, 'استرجاع نسخة احتياطية'), h('div', { class: 'card' },
    h('p', { class: 'small' }, 'يعمل فقط على مشروع جديد فاضي، ولا يمسح أي بيانات موجودة. تعود الحسابات بنفس كلمات المرور ورموز التحقق.'),
    form([field('ملف النسخة الاحتياطية', file), field('رمز الاسترداد', code, 'من الورقة')], 'استرجاع', async () => {
      const f = file.files?.[0];
      if (!f) throw problem('اختر الملف أولاً.');
      const bytes = new Uint8Array(await f.arrayBuffer());
      let s = ''; for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
      const r = await api.post('/api/restore', { recoveryCode: await typedCode(code, 'recovery'), backup: btoa(s) });
      toast(`تم الاسترجاع والتحقق (${r.rows} سجل). سجّل الدخول.`, 7000); loginScreen();
    })), link('رجوع', () => accountScreen('create')));
}

// ---------------------------------------------------------------- names code
async function namesScreen(session) {
  const { settings } = await api.get('/api/me');
  const next = async (secret) => { await vault.unlock(secret); pinScreen({ ...session, names: [...secret] }); };
  if (settings.namesCheck) {
    const code = codeBox('رمز الأسماء');
    return show(h('h1', { class: 'center' }, 'رمز الأسماء'), h('div', { class: 'card' },
      h('p', { class: 'small' }, 'أسماء المستثمرين وأرقامهم مشفّرة، ولا يقرأها إلا هاتف عليه هذا الرمز. يُكتب مرة واحدة على كل هاتف.'),
      form([field('رمز الأسماء', code, 'من الورقة')], 'متابعة', async () => {
        const secret = await codeToSecret(await typedCode(code, 'names'), 'names');
        if (!await vault.checkSecret(secret, settings.namesCheck)) throw problem(errorText('NAMES_CODE_WRONG'));
        code.value = ''; await next(secret);
      })), session.user.role === 'admin' ? link('ضاع رمز الأسماء؟ اعمل رمزاً جديداً', () => newNamesScreen(session, next)) : null);
  }
  if (session.user.role !== 'admin') return show(h('div', { class: 'card warn' }, 'يجب أن يفتح المسؤول التطبيق أولاً ليختار رمز الأسماء.'), link('رجوع', loginScreen));
  // first phone of a new installation: the code is created here, on the phone, and never leaves it except on paper
  const secret = crypto.getRandomValues(new Uint8Array(SECRET_BYTES));
  const text = await secretToCode(secret, 'names');
  showNewCode(secret, text, async (check) => {
    try { await api.post('/api/names-check', { check }); } catch (e) {
      if (e.code === 'NAMES_KEY_EXISTS') { toast(errorText(e.code), 7000); return namesScreen(session); } // the other admin was quicker
      throw e;
    }
    await next(secret);
  });
}

/** Shows a new names code; once the admin says it is on paper (a copy button is offered too), save(check) stores it. */
function showNewCode(secret, text, save, extra = null) {
  const onPaper = h('input', { type: 'checkbox', id: 'onpaper' });
  const copy = async () => {
    await navigator.clipboard.writeText(text); toast('تم نسخ الرمز. سيُمسح من الحافظة بعد دقيقة.', 5000);
    setTimeout(() => navigator.clipboard.writeText('').catch(() => {}), 60_000);
  };
  show(h('h1', { class: 'center' }, 'رمز الأسماء'), h('div', { class: 'card' },
    extra,
    h('p', {}, h('strong', {}, 'اكتب هذا الرمز الآن بالقلم على ورقتين، واحدة مع كل مسؤول. لن يظهر مرة أخرى، ولا يمكن لأحد استرجاعه:')),
    h('p', { class: 'num code center' }, text),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'block', onclick: () => copy().catch(() => toast('لم يمكن النسخ. اكتبه من الشاشة.')) }, 'نسخ الرمز')),
    h('p', { class: 'small' }, 'به فقط تُقرأ أسماء المستثمرين وأرقامهم. لو ضاع من الورق ومن الهاتفين معاً فلا يمكن لأحد استرجاع الأسماء (المبالغ لا تتأثر). ستحتاجه على الهاتف الثاني.'),
    form([h('label', { class: 'row', for: 'onpaper' }, h('span', {}, 'كتبت الرمز على ورقة، وراجعته حرفاً حرفاً'), onPaper)], 'متابعة', async () => {
      if (!onPaper.checked) throw problem('اكتب الرمز على ورقة أولاً، ثم ضع العلامة.');
      await save(await vault.makeCheck(secret));
    })));
}

/** The names code is lost: the paper recovery code allows a new one. Names written with the old one become unreadable. */
function newNamesScreen(session, next) {
  const code = codeBox('رمز الاسترداد');
  show(h('h1', { class: 'center' }, 'رمز أسماء جديد'), h('div', { class: 'card warn' },
    h('p', {}, 'استخدم هذا فقط لو رمز الأسماء ضاع ولا يوجد عند أي مسؤول.'),
    h('ul', {}, h('li', {}, 'الأسماء والأرقام والملاحظات المكتوبة بالرمز القديم لن تُقرأ بعد الآن. المبالغ والحسابات لا تتأثر، وتقدر تكتب الأسماء من جديد من "تعديل".'),
      h('li', {}, 'كل الأجهزة الأخرى ستخرج من البرنامج، وتحتاج إلى الرمز الجديد عند الدخول.'))),
  h('div', { class: 'card' }, form([field('رمز الاسترداد', code, 'من الورقة')], 'متابعة', async () => {
    const recoveryCode = await typedCode(code, 'recovery');
    const secret = crypto.getRandomValues(new Uint8Array(SECRET_BYTES));
    showNewCode(secret, await secretToCode(secret, 'names'), async (check) => {
      const r = await api.post('/api/names-check/reset', { recoveryCode, check });
      toast(r.investors ? `تم. ${r.investors} مستثمر يحتاج إلى كتابة اسمه من جديد.` : 'تم عمل رمز الأسماء الجديد.', 7000);
      await next(secret);
    }, h('p', { class: 'small' }, 'رمز الاسترداد صحيح الشكل. سيُحفظ الرمز الجديد بعد أن تكتبه هنا من الورقة.'));
  })), link('رجوع', () => namesScreen(session)));
}

// ---------------------------------------------------------------- PIN
export function pinProblem(a, b) {
  if (!/^\d{6,12}$/.test(a)) return 'الرمز يجب أن يكون ٦ أرقام على الأقل.';
  if (/^(\d)\1+$/.test(a) || '01234567890123'.includes(a) || '98765432109876'.includes(a)) return 'رمز سهل التخمين. اختر رمزاً آخر.';
  return a === b ? null : 'الرمزان غير متطابقين.';
}
function pinScreen(session) {
  const p1 = digitsInput(12, { type: 'password' });
  const p2 = digitsInput(12, { type: 'password' });
  show(h('h1', { class: 'center' }, 'اختر رمز PIN'), h('div', { class: 'card' },
    h('p', { class: 'small' }, 'يُطلب هذا الرمز كلما فتحت التطبيق. بدونه لا يمكن لأي شخص يأخذ الهاتف استخدام الحساب. لا تستخدم تاريخ ميلاد.'),
    form([field('الرمز', p1), field('تأكيد الرمز', p2)], 'متابعة', async () => {
      const bad = pinProblem(p1.value, p2.value); if (bad) throw problem(bad);
      await store.setupPin(p1.value, session);
      finish(session);
    })));
}
export function lockScreen() {
  store.lock(); vault.lock(); api.setToken(null);
  const pin = digitsInput(12, { type: 'password', 'aria-label': 'رمز PIN' });
  show(h('h1', { class: 'center' }, '🔒 أدخل رمز PIN'), h('div', { class: 'card' }, form([pin], 'فتح', async () => {
    const typed = pin.value; pin.value = '';
    let s; try { s = await store.unlock(typed); } catch (ex) {
      if (ex.message === 'WIPED') { toast('تم مسح البيانات المحلية بعد ٥ محاولات خاطئة. سجّل الدخول من جديد.', 7000); return loginScreen(); }
      throw problem(`رمز غير صحيح. المحاولات المتبقية: ${await store.pinTriesLeft()}`);
    }
    finish(s);
  })), link('نسيت الرمز', async () => {
    if (confirm('سيتم مسح البيانات المحلية من هذا الجهاز، وستحتاج إلى كلمة المرور ورمز التحقق ورمز الأسماء. متابعة؟')) { await store.wipe(); loginScreen(); }
  }));
  pin.focus();
}
