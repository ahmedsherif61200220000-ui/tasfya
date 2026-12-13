// Excel import screen: choose file -> checks on the phone -> preview computed by the server (nothing saved)
// -> explicit confirmation -> one atomic import. The server re-validates everything.
import * as api from './api.js';
import { h, frag, money, rate, num, dateText, toast, showError, confirmBox } from './ui.js';
import { errorText, PAYOUT } from './texts.js';
import { readXlsx } from './xlsx-read.js';
import { buildXlsx, XLSX_MIME } from './xlsx.js';
import { IMPORT_COLUMNS, sheetToRows, normalizeImportRow, MAX_IMPORT_ROWS } from '/shared/import.js';

const put = (root, ...c) => root.replaceChildren(frag(...c));
const card = (cls, ...c) => h('div', { class: 'card ' + cls }, ...c);
const colTitle = (key) => IMPORT_COLUMNS.find((c) => c.key === key)?.title ?? '';

function errorList(errors, total) {
  return card('alert', h('h2', {}, `أخطاء في الملف (${total ?? errors.length})`),
    h('p', { class: 'small' }, 'لم يُحفظ أي شيء. صحّح هذه السطور في Excel ثم اختر الملف مرة أخرى.'),
    h('ul', { class: 'list' }, errors.slice(0, 100).map((e) => h('li', {},
      h('strong', {}, 'سطر ', num(e.rowNo ?? '?')), e.field ? ` · ${colTitle(e.field)}` : '', ': ', errorText(e.code)))),
    errors.length > 100 ? h('p', { class: 'small' }, `و${errors.length - 100} خطأ آخر.`) : null);
}

export async function importScreen(root, params, query, today) {
  const out = h('div');
  const input = h('input', { type: 'file', accept: '.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'aria-label': 'اختيار ملف Excel' });
  const template = () => {
    const a = h('a', { href: URL.createObjectURL(new Blob([buildXlsx('المستثمرون', [IMPORT_COLUMNS.map((c) => c.title)])], { type: XLSX_MIME })), download: 'قالب-الاستيراد.xlsx' });
    document.body.append(a); a.click(); a.remove();
  };
  put(root,
    h('a', { href: '#/investors', class: 'no-print' }, '→ ', 'رجوع'),
    h('h1', {}, 'استيراد من Excel'),
    card('', h('h2', {}, 'قبل البدء'),
      h('ul', { class: 'small' },
        h('li', {}, 'كل سطر = إيداع واحد. مستثمر له أكثر من إيداع = أكثر من سطر بنفس الهاتف (أو نفس الاسم إذا لم يوجد هاتف).'),
        h('li', {}, h('strong', {}, 'التاريخ = بداية الدورة الحالية'), ' لكل إيداع (وليس تاريخ أول إيداع). التاريخ الأقدم يبقى خارج النظام.'),
        h('li', {}, 'النسبة تُكتب كرقم مثل 1.6 (وليس 1,6 ولا كنسبة مئوية من Excel).'),
        h('li', {}, '"أقساط مدفوعة": عدد الأقساط الشهرية من الدورة الحالية التي دُفعت بالفعل قبل النظام. اتركه فارغاً إن لم يُدفع شيء.'),
        h('li', {}, 'الاستيراد لا يغيّر رصيد النقدية. إذا أردت تسجيل السيولة الحالية: سجل النقدية ← وارد آخر "رصيد افتتاحي".'),
        h('li', {}, h('strong', {}, 'راجع التواريخ في المعاينة: '), 'Excel قد يقلب اليوم والشهر حسب إعدادات الجهاز.')),
      h('p', { class: 'small' }, 'الأعمدة: ', IMPORT_COLUMNS.map((c) => c.title + (c.required ? '' : ' (اختياري)')).join(' · ')),
      h('div', { class: 'actions' }, h('button', { onclick: template }, 'تنزيل القالب'))),
    card('', h('label', {}, 'ملف Excel ‏(xlsx)'), input),
    out);

  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    if (!file) return;
    put(out, card('', 'جارٍ قراءة الملف…'));
    let rows;
    try {
      const { rows: matrix } = await readXlsx(await file.arrayBuffer());
      const s = sheetToRows(matrix);
      if (s.missing.length) return put(out, card('alert', h('strong', {}, 'أعمدة ناقصة: '), s.missing.join('، '), h('p', { class: 'small' }, 'السطر الأول في الملف يجب أن يحتوي على عناوين الأعمدة. استخدم "تنزيل القالب".')));
      if (!s.rows.length) return put(out, card('alert', 'الملف لا يحتوي على بيانات بعد سطر العناوين.'));
      if (s.rows.length > MAX_IMPORT_ROWS) return put(out, card('alert', `الحد الأقصى ${MAX_IMPORT_ROWS} سطر في المرة الواحدة. قسّم الملف.`));
      rows = s.rows;
    } catch (e) { return put(out, card('alert', errorText(/^XLSX_/.test(e.message) ? e.message : 'XLSX_UNREADABLE'))); }
    // first pass on the phone (same rules as the server) for instant feedback
    const local = rows.flatMap((r) => normalizeImportRow(r, today).errors.map((e) => ({ rowNo: r.rowNo, ...e })));
    if (local.length) return put(out, errorList(local));
    await preview(out, rows, file.name);
  });
}

async function preview(out, rows, fileName) {
  let p;
  try { p = await api.post('/api/import/preview', { rows, fileName }); } catch (e) {
    if (e.code === 'IMPORT_INVALID') return put(out, errorList(e.details?.errors ?? [], e.details?.count));
    if (e.code === 'IMPORT_ROW_FAILED') return put(out, card('alert', `سطر ${e.details?.rowNo}: `, errorText(e.details?.code)));
    return put(out, card('alert', errorText(e.code)));
  }
  const s = p.summary;
  const confirmBoxEl = h('input', { type: 'checkbox', id: 'imp-ok' });
  const btn = h('button', { class: 'primary', disabled: true }, 'استيراد');
  confirmBoxEl.addEventListener('change', () => { btn.disabled = !confirmBoxEl.checked; });
  const key = crypto.randomUUID(); // one key per confirmed plan: a retry can never import twice
  btn.addEventListener('click', async () => {
    const ok = await confirmBox('تأكيد الاستيراد', [
      h('p', {}, `سيتم إنشاء ${s.investorsNew} مستثمر جديد وإضافة ${s.deposits} إيداع بإجمالي `, money(s.capital), '.'),
      h('p', { class: 'small' }, 'العملية كاملة أو لا شيء. لا تُحذف بعدها، والتصحيح يكون بإلغاء الإيداع مع ذكر السبب.')]);
    if (!ok) return;
    btn.disabled = true;
    try {
      const r = await api.post('/api/import', { rows, fileName, expectedDigest: p.digest }, key);
      toast(`تم الاستيراد: ${r.summary.deposits} إيداع.`);
      location.hash = '#/investors';
    } catch (e) {
      if (e.code === 'IMPORT_PLAN_CHANGED') { toast('تغيّرت البيانات منذ المعاينة (ربما أضاف الزميل مستثمراً). راجع المعاينة الجديدة.', 7000); return preview(out, rows, fileName); }
      btn.disabled = false; showError(e);
    }
  });
  const stat = (label, value) => h('div', { class: 'card stat' }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value));
  put(out,
    h('h2', {}, 'المعاينة — لم يُحفظ شيء بعد'),
    h('div', { class: 'grid' },
      stat('إيداعات', num(s.deposits)), stat('مستثمرون جدد', num(s.investorsNew)),
      stat('مستثمرون موجودون', num(s.investorsExisting)), stat('إجمالي رأس المال', money(s.capital)),
      stat('الأرباح الشهرية', money(s.monthlyProfit)), stat('أقساط مدفوعة قبل النظام', frag(num(s.paidCount), ' · ', money(s.paidAmount)))),
    s.overdueCount ? card('warn', `بعد الاستيراد سيظهر ${s.overdueCount} قسط مستحق غير مدفوع بإجمالي `, money(s.overdueAmount), '. إذا كانت مدفوعة بالفعل، صحّح عمود "أقساط مدفوعة".') : null,
    h('ul', { class: 'list' }, p.rows.map((r) => h('li', {},
      h('div', { class: 'row' }, h('strong', {}, r.name), money(r.principal)),
      h('div', { class: 'row small' }, h('span', {}, 'سطر ', num(r.rowNo)), h('span', {}, rate(r.ratePpm), ' · ', PAYOUT[r.payout] ?? r.payout, ' · تصفية كل ', num(r.tasfyaMonths), ' شهر')),
      h('div', { class: 'small' }, 'بداية الدورة الحالية: ', h('strong', {}, dateText(r.startDate)), r.paid ? frag(' · مدفوع: ', num(r.paid)) : null, r.overdue ? frag(' · ', h('span', { class: 'tag red' }, 'مستحق: ', num(r.overdue))) : null),
      r.existing ? h('span', { class: 'tag' }, 'يُضاف إلى مستثمر موجود: ', r.existing) : h('span', { class: 'tag grey' }, 'مستثمر جديد'),
      r.nameDiffers ? h('p', { class: 'small error' }, 'الاسم في الملف يختلف عن الاسم المسجل لنفس الهاتف.') : null,
      r.sameNameExists ? h('p', { class: 'small error' }, 'يوجد مستثمر مسجل بنفس الاسم وسيُنشأ مستثمر جديد. أضف الهاتف في الملف إذا كان نفس الشخص.') : null))),
    card('', h('label', { class: 'check' }, confirmBoxEl, ' راجعت الأسماء والمبالغ والتواريخ'), h('div', { class: 'actions' }, btn)));
}
