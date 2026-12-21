// Tiny DOM helpers. Text is always inserted as text nodes (never innerHTML), so data cannot inject markup.
import { formatMoney, parseMoney, formatRate } from '../shared/money.js';
import { errorText } from './texts.js';
import { onlyDigits } from '../shared/codes.js';

export const prefs = { currency: 'ج.م', digits: 'latn', companyName: '' };

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === false || v == null) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'value') el.value = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}
export const frag = (...c) => { const f = document.createDocumentFragment(); for (const x of c.flat(Infinity)) if (x != null && x !== false) f.append(x instanceof Node ? x : String(x)); return f; };

/** Money cell: number isolated LTR, currency after it. */
export function money(piasters, { sign = false, cls = '' } = {}) {
  const v = BigInt(piasters ?? 0);
  return h('span', { class: `num ${cls} ${sign ? (v > 0n ? 'pos' : v < 0n ? 'neg' : '') : ''}`.trim() }, `${formatMoney(v, { digits: prefs.digits, sign })} ${prefs.currency}`);
}
export const rate = (ppm) => h('span', { class: 'num' }, formatRate(BigInt(ppm)) + '%');
export const num = (n) => h('span', { class: 'num' }, prefs.digits === 'arab' ? String(n).replace(/\d/g, (d) => '٠١٢٣٤٥٦٧٨٩'[d]) : String(n));

const MONTHS = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
/** "2026-01-31" -> "31 يناير 2026" */
export function dateText(iso) {
  if (!iso) return '—';
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  const n = (x) => (prefs.digits === 'arab' ? String(x).replace(/\d/g, (c) => '٠١٢٣٤٥٦٧٨٩'[c]) : String(x));
  return `${n(d)} ${MONTHS[m - 1]} ${n(y)}`;
}
/** "2026-02" -> "فبراير 2026" */
export const monthText = (period) => (period ? dateText(period + '-01').replace(/^\S+ /, '') : '—');
/** What an installment pays for: one month, or (annual payout) all the months up to one. */
export const profitText = ({ period, payout }) => (payout === 'annual' ? 'أرباح حتى آخر ' : 'ربح ') + monthText(period);
export function dateTimeText(iso) {
  if (!iso) return '—';
  const t = new Date(iso);
  return new Intl.DateTimeFormat('ar-EG-u-nu-' + (prefs.digits === 'arab' ? 'arab' : 'latn'), { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Cairo' }).format(t);
}

let toastTimer;
export function toast(msg, ms = 3500) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
export const showError = (e) => toast(errorText(e?.code ?? 'INTERNAL'), 6000);

/** Modal dialog. content: Node. Resolves with the value of the pressed button. */
export function dialog(title, content, buttons = [{ label: 'إغلاق', value: null }]) {
  return new Promise((resolve) => {
    const d = h('dialog', {}, h('div', { class: 'dlg' }, h('h2', {}, title), content,
      h('div', { class: 'actions end' }, buttons.map((b) => h('button', { class: b.class ?? '', type: 'button', onclick: async () => {
        if (b.validate) { const ok = await b.validate(); if (!ok) return; }
        d.close(); d.remove(); resolve(b.value);
      } }, b.label)))));
    d.addEventListener('cancel', () => { d.remove(); resolve(null); });
    d.addEventListener('click', (e) => { if (e.target.closest('a[href]')) { d.close(); d.remove(); resolve(null); } }); // a link leaves the dialog
    document.body.append(d); d.showModal();
  });
}
export async function confirmBox(title, lines, { okLabel = 'تأكيد', danger = false } = {}) {
  const v = await dialog(title, h('div', { class: 'stack' }, lines), [{ label: 'رجوع', value: false }, { label: okLabel, value: true, class: danger ? 'danger' : 'primary' }]);
  return v === true;
}
/** Ask for a reason (required for corrections). */
export async function askReason(title, explanation, min = 3) {
  const input = h('textarea', { rows: 3, maxlength: 500, placeholder: 'اكتب السبب…' });
  const err = h('p', { class: 'error', hidden: true });
  const v = await dialog(title, h('div', {}, h('p', {}, explanation), input, err), [
    { label: 'رجوع', value: null },
    { label: 'تأكيد', class: 'danger', value: 'ok', validate: () => { if (input.value.trim().length < min) { err.textContent = min > 3 ? 'اكتب سبباً واضحاً (١٠ أحرف على الأقل).' : 'اكتب السبب.'; err.hidden = false; return false; } return true; } },
  ]);
  return v ? input.value.trim() : null;
}

/** Amount input: accepts Arabic or Western digits; shows the parsed value below while typing. */
export function amountInput({ value = '', placeholder = '0', id } = {}) {
  const input = h('input', { class: 'amount', inputmode: 'decimal', autocomplete: 'off', placeholder, id, value });
  const echo = h('div', { class: 'hint num' });
  const update = () => {
    if (!input.value.trim()) { echo.textContent = ''; return; }
    try { echo.textContent = `= ${formatMoney(parseMoney(input.value), { digits: prefs.digits })} ${prefs.currency}`; echo.classList.remove('error'); }
    catch { echo.textContent = 'رقم غير صحيح'; echo.classList.add('error'); }
  };
  input.addEventListener('input', update); update();
  const wrap = h('div', {}, input, echo);
  wrap.getPiasters = () => parseMoney(input.value);
  wrap.input = input;
  return wrap;
}

/** WhatsApp link with a prefilled message. Egyptian local numbers (01xxxxxxxxx) become 20xxxxxxxxxx. */
export function whatsappLink(phone, text) {
  let p = String(phone ?? '').replace(/[^\d+]/g, '');
  if (p.startsWith('+')) p = p.slice(1); else if (p.startsWith('00')) p = p.slice(2); else if (/^01\d{9}$/.test(p)) p = '2' + p;
  return `https://wa.me/${p}?text=${encodeURIComponent(text)}`;
}
export const plainMoney = (p) => `${formatMoney(BigInt(p), { digits: prefs.digits })} ${prefs.currency}`;

/** A field for digits only. No maxlength: it would cut a pasted "123 456" to five digits before the space is removed. */
export const digitsInput = (max, attrs) => h('input', { class: 'pin', inputmode: 'numeric', autocomplete: 'off', ...attrs, oninput: (e) => { const v = onlyDigits(e.target.value, max); if (v !== e.target.value) e.target.value = v; } });
export const totpInput = () => digitsInput(6, { autocomplete: 'one-time-code' });
export function field(labelText, control, hint) {
  return h('div', {}, h('label', {}, labelText, hint ? h('span', { class: 'hint' }, ' — ', hint) : null), control);
}
export function chips(options, current, onPick) {
  return h('div', { class: 'chips', role: 'group' }, options.map(([v, label]) => h('button', { type: 'button', 'aria-pressed': String(v === current), onclick: () => onPick(v) }, label)));
}
