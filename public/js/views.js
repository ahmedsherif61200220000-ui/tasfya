// Screens. Each view renders into the main element. All figures come from the server (derived from records);
// the app never computes balances on its own except to preview what the user is typing.
import * as api from './api.js';
import * as store from './store.js';
import { h, frag, money, rate, num, dateText, dateTimeText, toast, showError, dialog, confirmBox, askReason, amountInput, whatsappLink, plainMoney, field, chips, prefs } from './ui.js';
import { KIND, PAYOUT, CYCLE_STATE, DEPOSIT_STATUS, INST_STATUS, AUDIT_ACTION, ENTITY, errorText } from './texts.js';
import { parseMoney, parseRate, formatRate, formatMoney } from '/shared/money.js';
import { addMonths } from '/shared/dates.js';
import { buildXlsx, XLSX_MIME } from './xlsx.js';

export const session = { user: null, today: null };
const go = (hash) => { location.hash = hash; };
const put = (root, ...children) => root.replaceChildren(frag(...children)); // drops null/false, flattens arrays
const card = (cls, ...c) => h('div', { class: 'card ' + cls }, ...c);
const isAdmin = () => session.user?.role === 'admin';
const back = (hash, label = 'رجوع') => h('a', { href: hash ?? '#/', class: 'no-print', onclick: hash ? null : (e) => { e.preventDefault(); history.back(); } }, '→ ', label);
const METHODS = [['نقدي', 'نقدي'], ['تحويل بنكي', 'تحويل بنكي'], ['محفظة إلكترونية', 'محفظة إلكترونية'], ['شيك', 'شيك'], ['أخرى', 'أخرى']];
const OFFSITE_ERRORS = { STALE: 'آخر رفع ناجح أقدم من يوم', NEVER_RAN: 'لم يتم أي رفع بعد', 'not configured': 'مفاتيح Backblaze لم تُكتب بعد في offsite.env', 'upload error': 'خطأ أثناء الرفع (الإنترنت أو المفاتيح)', 'remote copy incomplete': 'النسخة على Backblaze غير مكتملة' };
const select = (opts, value) => h('select', {}, opts.map(([v, l]) => h('option', { value: v, selected: v === value }, l)));

// ======================================================================== Home
export async function home(root) {
  const d = await api.get('/api/dashboard');
  const b = d.backup;
  const stat = (label, value, cls = '', onclick) => h('div', { class: 'card stat ' + cls, role: onclick ? 'button' : null, tabindex: onclick ? 0 : null, onclick }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value));
  const alerts = [];
  if (BigInt(d.overdue.amount) > 0n) alerts.push(card('alert', h('div', { class: 'row' }, h('strong', {}, `مدفوعات متأخرة (${d.overdue.count})`), money(d.overdue.amount)), h('div', { class: 'actions' }, h('button', { class: 'small', onclick: () => go('#/payments') }, 'عرض ودفع'))));
  if (d.tasfyaAwaiting > 0) alerts.push(card('warn', h('div', { class: 'row' }, h('strong', {}, 'تصفيات انتهت مدتها وتنتظر إدخال قيمة العمل'), num(d.tasfyaAwaiting)), h('div', { class: 'actions' }, h('button', { class: 'small', onclick: () => go('#/tasfya') }, 'فتح التصفية'))));
  if (b?.offsiteSync && !b.offsiteSync.ok) alerts.push(card('warn', h('strong', {}, '⚠ النسخة الخارجية (خارج الخادم) لم تُرفع منذ أكثر من يوم'), h('p', { class: 'small' }, 'النسخ على الخادم نفسه سليمة، لكن لو ضاع الخادم لن تكون هناك نسخة حديثة. راجع الإعدادات ← النسخ الاحتياطي.')));
  if (b && !b.healthy) alerts.push(card('alert', h('strong', {}, '⚠ النسخ الاحتياطي غير سليم'), h('p', {}, b.lastSuccess ? `آخر نسخة ناجحة ومُتحقق منها: ${dateTimeText(b.lastSuccess.at)}` : 'لا توجد نسخة احتياطية ناجحة بعد.'), b.lastFailure ? h('p', { class: 'small' }, `آخر فشل: ${dateTimeText(b.lastFailure.at)}`) : null));
  put(root, 
    h('h1', {}, 'الرئيسية'),
    ...alerts,
    h('div', { class: 'grid' },
      stat('رأس المال النشط', money(d.activeCapital), '', () => go('#/investors')),
      stat('المستثمرون النشطون', num(d.activeInvestors), '', () => go('#/investors')),
      stat('الأرباح الشهرية المتفق عليها', money(d.monthlyProfit)),
      stat('السيولة المسجلة', money(d.cash), BigInt(d.cash) < 0n ? 'alert' : '', () => go('#/cash')),
      stat('مستحق خلال ٧ أيام', money(d.dueNext7.amount), '', () => go('#/payments')),
      stat('فروق تصفية مستحقة الدفع', money(d.settlementsPayable), '', () => go('#/payments')),
      stat('مبالغ مطلوب استردادها', money(d.refundsReceivable), '', () => go('#/payments')),
      stat('تصفيات خلال ٣٠ يوماً', num(d.tasfyaNext30), '', () => go('#/tasfya')),
    ),
    BigInt(d.withdrawalsDue) > 0n ? card('warn', h('div', { class: 'row' }, h('span', {}, 'رؤوس أموال مستحقة الرد'), money(d.withdrawalsDue))) : null,
    h('div', { class: 'actions' },
      isAdmin() ? h('button', { class: 'primary', onclick: () => go('#/payments') }, 'تسجيل دفعة') : null,
      isAdmin() ? h('button', { onclick: () => newInvestorDialog() }, '+ مستثمر جديد') : null,
    ),
    h('p', { class: 'small muted' }, `تاريخ اليوم (حسب الخادم): ${dateText(d.today)}`, b?.lastSuccess ? ` · آخر نسخة احتياطية متحقق منها: ${dateTimeText(b.lastSuccess.at)}` : ''),
  );
}

// ======================================================================== Investors
export async function investors(root, params, query) {
  let status = query.get('status') ?? 'active';
  const search = h('input', { type: 'search', placeholder: 'بحث بالاسم أو رقم الهاتف', value: query.get('q') ?? '', 'aria-label': 'بحث' });
  const list = h('ul', { class: 'list' });
  const load = async () => {
    const r = await api.get(`/api/investors?status=${status}&q=${encodeURIComponent(search.value.trim())}`);
    list.replaceChildren(...(r.investors.length ? r.investors.map((i) => h('li', { role: 'button', tabindex: 0, onclick: () => go('#/investor/' + i.id) },
      h('div', { class: 'row' }, h('strong', {}, i.name), money(i.totals.activePrincipal)),
      h('div', { class: 'row small muted' }, h('span', { class: 'num' }, i.phone ?? ''), h('span', {}, 'شهرياً: ', money(i.totals.monthlyProfit))),
      BigInt(i.totals.dueNow) > 0n ? h('span', { class: 'tag red' }, 'متأخر: ', money(i.totals.dueNow)) : null,
      i.archived_at ? h('span', { class: 'tag grey' }, 'مؤرشف') : null,
    )) : [h('li', { class: 'empty' }, 'لا توجد نتائج.')]));
  };
  let timer; search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(load, 250); });
  const chipBox = h('div');
  const renderChips = () => chipBox.replaceChildren(chips([['active', 'النشطون'], ['archived', 'المؤرشفون'], ['all', 'الكل']], status, (v) => { status = v; renderChips(); load(); }));
  renderChips();
  put(root, h('div', { class: 'row' }, h('h1', {}, 'المستثمرون'), isAdmin() ? h('div', { class: 'actions' }, h('button', { class: 'small', onclick: () => go('#/import') }, 'استيراد Excel'), h('button', { class: 'primary small', onclick: () => newInvestorDialog() }, '+ جديد')) : null), search, chipBox, card('', list));
  await load();
}

async function newInvestorDialog(existing) {
  const name = h('input', { value: existing?.name ?? '', maxlength: 120, autocomplete: 'off' });
  const phone = h('input', { value: existing?.phone ?? '', inputmode: 'tel', class: 'num', placeholder: '01xxxxxxxxx' });
  const notes = h('textarea', { rows: 2, maxlength: 2000 }, existing?.notes ?? '');
  const err = h('p', { class: 'error', hidden: true });
  let result = null;
  await dialog(existing ? 'تعديل بيانات المستثمر' : 'مستثمر جديد', h('div', {}, field('الاسم', name), field('رقم الهاتف', phone, 'اختياري'), field('ملاحظات', notes, 'اختياري'), err), [
    { label: 'رجوع', value: null },
    { label: 'حفظ', class: 'primary', validate: async () => {
      try {
        const body = { name: name.value, phone: phone.value || null, notes: notes.value || null };
        result = existing ? await api.patch(`/api/investors/${existing.id}`, { ...body, version: existing.version }) : await api.post('/api/investors', body);
        return true;
      } catch (e) { err.textContent = errorText(e.code); err.hidden = false; return false; }
    } },
  ]);
  if (result && !existing) go('#/investor/' + result.investor.id);
  return result;
}

// ======================================================================== Investor detail
export async function investor(root, [id]) {
  const r = await api.get('/api/investors/' + id);
  const inv = r.investor, t = r.totals;
  const wa = inv.phone ? h('a', { class: 'btn small', href: whatsappLink(inv.phone, `السلام عليكم أ/ ${inv.name}،\nرأس المال: ${plainMoney(t.activePrincipal)}\nالربح الشهري: ${plainMoney(t.monthlyProfit)}`), target: '_blank', rel: 'noopener noreferrer' }, 'واتساب') : null;
  const deps = r.deposits.filter((d) => d.status !== 'cancelled');
  const cancelled = r.deposits.filter((d) => d.status === 'cancelled');
  put(root, 
    back('#/investors', 'المستثمرون'),
    h('div', { class: 'row' }, h('h1', {}, inv.name), inv.archived_at ? h('span', { class: 'tag grey' }, 'مؤرشف') : null),
    h('p', { class: 'muted' }, h('span', { class: 'num' }, inv.phone ?? 'بدون هاتف'), inv.notes ? ' · ' + inv.notes : ''),
    h('div', { class: 'grid' },
      card('stat', h('div', { class: 'label' }, 'رأس المال النشط'), h('div', { class: 'value' }, money(t.activePrincipal))),
      card('stat', h('div', { class: 'label' }, 'الربح الشهري'), h('div', { class: 'value' }, money(t.monthlyProfit))),
      card('stat ' + (BigInt(t.owedToInvestor) > 0n ? 'warn' : ''), h('div', { class: 'label' }, 'مستحق له الآن'), h('div', { class: 'value' }, money(t.owedToInvestor))),
      card('stat ' + (BigInt(t.owedByInvestor) > 0n ? 'warn' : ''), h('div', { class: 'label' }, 'مطلوب منه'), h('div', { class: 'value' }, money(t.owedByInvestor))),
    ),
    h('div', { class: 'actions' },
      isAdmin() && !inv.archived_at ? h('button', { class: 'primary', onclick: () => newDepositDialog(inv).then((ok) => ok && investor(root, [id])) }, '+ إيداع جديد') : null,
      wa,
      h('button', { class: 'small', onclick: () => go(`#/statement/${id}`) }, 'كشف حساب للطباعة'),
      isAdmin() ? h('button', { class: 'small', onclick: () => newInvestorDialog(inv).then((x) => x && investor(root, [id])) }, 'تعديل') : null,
      isAdmin() ? h('button', { class: 'small ghost', onclick: async () => {
        const reason = await askReason(inv.archived_at ? 'إلغاء الأرشفة' : 'أرشفة المستثمر', inv.archived_at ? 'سيعود المستثمر إلى قائمة النشطين.' : 'الأرشفة لا تحذف أي بيانات. لا يمكن أرشفة مستثمر لديه إيداعات نشطة أو أرصدة مفتوحة.');
        if (!reason) return;
        try { await api.post(`/api/investors/${id}/${inv.archived_at ? 'unarchive' : 'archive'}`, { reason }); toast('تم.'); investor(root, [id]); } catch (e) { showError(e); }
      } }, inv.archived_at ? 'إلغاء الأرشفة' : 'أرشفة') : null,
    ),
    h('h2', {}, `الإيداعات (${deps.length})`),
    deps.length ? deps.map((d) => depositCard(d, inv, () => investor(root, [id]))) : h('p', { class: 'empty' }, 'لا توجد إيداعات.'),
    cancelled.length ? h('details', {}, h('summary', {}, `إيداعات ملغاة (${cancelled.length})`), cancelled.map((d) => h('p', { class: 'small' }, money(d.principal), ' · ', dateText(d.startDate), ' · السبب: ', d.cancelReason))) : null,
    h('h2', {}, 'سجل الحركات'),
    ledgerList(r.ledger, () => investor(root, [id])),
    h('div', { class: 'actions' }, h('a', { class: 'btn small', href: `#/audit?investor=${id}` }, 'سجل التعديلات لهذا المستثمر')),
  );
}

function depositCard(d, inv, refresh) {
  const cur = d.currentCycle;
  const st = h('span', { class: 'tag ' + (d.status === 'active' ? 'green' : 'grey') }, DEPOSIT_STATUS[d.status]);
  return card('',
    h('div', { class: 'row' }, h('strong', {}, money(d.principal)), st),
    h('div', { class: 'small muted' }, 'بتاريخ ', dateText(d.startDate), ' · نسبة ', rate(d.ratePpm), ' شهرياً · صرف ', PAYOUT[d.payout], ' · تصفية كل ', num(d.tasfyaMonths), ' شهر'),
    cur && d.status === 'active' ? h('p', {}, 'الدورة الحالية ', num(cur.no), ': ', dateText(cur.startDate), ' ← ', dateText(cur.endDate), ' · رأس المال ', money(cur.principal), ' · ', rate(cur.ratePpm)) : null,
    d.changes.length ? h('div', { class: 'small' }, d.changes.map((c) => h('div', { class: 'row' },
      h('span', {}, '⏱ ', c.type === 'RATE' ? ['تغيير النسبة إلى ', rate(c.ratePpm)] : c.type === 'WITHDRAW_FULL' ? 'سحب كامل لرأس المال' : ['سحب جزئي ', money(c.amount)], ' من الدورة ', num(c.effectiveCycleNo)),
      isAdmin() ? h('button', { class: 'small ghost', onclick: async () => {
        const reason = await askReason('إلغاء التغيير المجدول', 'يمكن الإلغاء فقط قبل موعد التنفيذ.'); if (!reason) return;
        try { await api.post(`/api/changes/${c.id}/cancel`, { reason }); refresh(); } catch (e) { showError(e); }
      } }, 'إلغاء') : null))) : null,
    d.withdrawals.filter((w) => BigInt(w.outstanding) > 0n).map((w) => h('div', { class: 'row card warn' },
      h('span', {}, w.applied ? 'رأس مال مستحق الرد منذ ' : 'سحب مجدول في ', dateText(w.dueDate), ': ', money(w.outstanding)),
      isAdmin() && w.applied ? h('button', { class: 'small primary', onclick: () => payDialog([{ kind: 'CAPITAL_OUT', depositId: d.id, termChangeId: w.termChangeId, amount: w.outstanding, label: 'رد رأس مال' }], inv).then(refresh) }, 'دفع') : null)),
    h('details', {}, h('summary', {}, `الدورات والأقساط (${d.cycles.length})`), d.cycles.slice().reverse().map((c) => cycleBlock(d, c, inv, refresh))),
    isAdmin() && d.status === 'active' ? h('div', { class: 'actions' },
      h('button', { class: 'small', onclick: () => changeDialog(d, 'RATE').then((ok) => ok && refresh()) }, 'تغيير النسبة'),
      h('button', { class: 'small', onclick: () => changeDialog(d, 'WITHDRAW_PARTIAL').then((ok) => ok && refresh()) }, 'سحب جزئي'),
      h('button', { class: 'small', onclick: () => changeDialog(d, 'WITHDRAW_FULL').then((ok) => ok && refresh()) }, 'سحب كامل'),
      h('button', { class: 'small ghost', onclick: async () => {
        const reason = await askReason('إلغاء الإيداع (تسجيل خاطئ)', 'استخدم هذا فقط إذا سُجّل الإيداع بالخطأ (مثلاً مبلغ خاطئ). يبقى في السجل مع السبب، ويُلغى أثره على النقدية. بعدها سجّل الإيداع الصحيح.');
        if (!reason) return;
        try { await api.post(`/api/deposits/${d.id}/cancel`, { reason }); toast('تم إلغاء الإيداع.'); refresh(); } catch (e) { showError(e); }
      } }, 'إلغاء الإيداع (خطأ)')) : null,
  );
}

function cycleBlock(d, c, inv, refresh) {
  const tag = h('span', { class: 'tag ' + ({ closed: 'green', awaiting_tasfya: 'red', open: '', future: 'grey' }[c.state]) }, CYCLE_STATE[c.state]);
  const due = c.installments.filter((i) => BigInt(i.remaining) > 0n && i.status !== 'upcoming');
  return h('div', { class: 'card' },
    h('div', { class: 'row' }, h('strong', {}, 'الدورة ', num(c.no)), tag),
    h('div', { class: 'small muted' }, dateText(c.startDate), ' ← ', dateText(c.endDate), ' · رأس المال ', money(c.principal), ' · ', rate(c.ratePpm), ' · الربح العادي ', money(c.ordinaryTotal), ' · المدفوع ', money(c.profitPaid)),
    c.installments.length ? h('ul', { class: 'list small' }, c.installments.map((i) => h('li', { class: 'row' },
      h('span', {}, 'قسط ', num(i.no), ' · ', dateText(i.dueDate)),
      h('span', {}, money(i.amount), ' ', h('span', { class: 'tag ' + (i.status.includes('overdue') ? 'red' : i.status === 'paid' ? 'green' : 'grey') }, INST_STATUS[i.status])),
      isAdmin() && BigInt(i.remaining) > 0n ? h('button', { class: 'small', onclick: () => payDialog([{ kind: 'PROFIT', depositId: d.id, cycleNo: c.no, installmentNo: i.no, amount: i.remaining, label: `أرباح الدورة ${c.no} قسط ${i.no}` }], inv).then(refresh) }, 'دفع') : null,
    ))) : null,
    isAdmin() && due.length > 1 ? h('button', { class: 'small', onclick: () => payDialog(due.map((i) => ({ kind: 'PROFIT', depositId: d.id, cycleNo: c.no, installmentNo: i.no, amount: i.remaining, label: `أرباح الدورة ${c.no} قسط ${i.no}` })), inv).then(refresh) }, 'دفع كل المستحق') : null,
    c.closure ? h('div', {},
      h('p', {}, 'قيمة العمل: ', money(c.closure.workValue), ' · نتيجة التصفية: ', money(c.closure.settlement, { sign: true }), c.settlement ? [' · المتبقي: ', money(c.settlement.outstanding, { sign: true })] : ''),
      h('div', { class: 'actions' },
        h('a', { class: 'btn small', href: `#/closure/${inv.id}/${d.id}/${c.no}` }, 'ملخص التصفية'),
        isAdmin() && BigInt(c.settlement.outstanding) !== 0n ? settlementButton(d, c, inv, refresh) : null,
        isAdmin() ? h('button', { class: 'small ghost', onclick: () => reverseClosure(c, refresh) }, 'تصحيح التصفية') : null)) : null,
    isAdmin() && c.state === 'awaiting_tasfya' ? h('button', { class: 'primary small', onclick: () => tasfyaDialog({ investorId: inv.id, investorName: inv.name, depositId: d.id, cycle: c }).then(refresh) }, 'إجراء التصفية') : null,
  );
}
function settlementButton(d, c, inv, refresh) {
  const o = BigInt(c.settlement.outstanding);
  const kind = o > 0n ? 'SETTLEMENT_PAYOUT' : 'SETTLEMENT_REFUND';
  return h('button', { class: 'small primary', onclick: () => payDialog([{ kind, depositId: d.id, cycleNo: c.no, amount: (o > 0n ? o : -o).toString(), label: o > 0n ? `صرف فرق تصفية الدورة ${c.no}` : `استلام فرق تصفية الدورة ${c.no} من المستثمر` }], inv).then(refresh) }, o > 0n ? 'صرف الفرق للمستثمر' : 'استلام الفرق من المستثمر');
}
async function reverseClosure(c, refresh) {
  const reason = await askReason('تصحيح تصفية مغلقة', 'سيتم إلغاء التصفية الحالية مع الاحتفاظ بها في السجل، ثم يمكنك إجراء التصفية من جديد بالقيمة الصحيحة. أي مبالغ صُرفت أو استُلمت تبقى محسوبة.', 10);
  if (!reason) return;
  try { await api.post(`/api/closures/${c.closure.id}/reverse`, { reason }); toast('أُلغيت التصفية. أعد إجراءها بالقيمة الصحيحة.'); refresh(); } catch (e) { showError(e); }
}

function ledgerList(entries, refresh) {
  if (!entries.length) return h('p', { class: 'empty' }, 'لا توجد حركات.');
  return card('', h('ul', { class: 'list' }, entries.slice().reverse().map((l) => h('li', {},
    h('div', { class: 'row' }, h('span', {}, KIND[l.kind] ?? l.kind, l.kind === 'REVERSAL' ? [' لـ ', KIND[l.orig_kind]] : '', l.cycle_no ? [' · دورة ', num(l.cycle_no)] : '', l.installment_no ? [' قسط ', num(l.installment_no)] : ''), money(l.amount, { cls: l.reversed ? 'muted' : '' })),
    h('div', { class: 'row small muted' }, h('span', {}, dateText(l.business_date), ' · إيصال ', num(l.receipt_no), ' · ', l.by_name ?? '', l.method ? ' · ' + l.method : ''),
      h('span', {}, l.reversed ? h('span', { class: 'tag grey' }, 'ملغاة') : null,
        h('a', { href: `#/receipt/${l.receipt_no}`, class: 'no-print' }, 'إيصال'),
        isAdmin() && !l.reversed && l.kind !== 'REVERSAL' && l.kind !== 'CAPITAL_IN' ? h('button', { class: 'small ghost', onclick: async () => {
          const reason = await askReason('إلغاء حركة', 'ستُسجّل حركة إلغاء تعكس أثر هذه العملية. تبقى العملية الأصلية ظاهرة في السجل.');
          if (!reason) return;
          try { await api.post(`/api/ledger/${l.id}/reverse`, { reason }); toast('تم الإلغاء.'); refresh(); } catch (e) { showError(e); }
        } }, 'إلغاء') : null)),
    l.note ? h('div', { class: 'small' }, l.note) : null,
  ))));
}

// ======================================================================== Deposits & term changes
async function newDepositDialog(inv) {
  const amount = amountInput({ placeholder: '100000' });
  const rateIn = h('input', { class: 'amount', inputmode: 'decimal', value: '1.6' });
  const rateChips = h('div', { class: 'chips' }, ['1.6', '3.2'].map((v) => h('button', { type: 'button', onclick: () => { rateIn.value = v; preview(); } }, v + '%')));
  const start = h('input', { type: 'date', value: session.today });
  const payout = select([['monthly', 'شهري'], ['annual', 'سنوي']], 'monthly');
  const tasfya = select([['12', 'كل ١٢ شهراً'], ['6', 'كل ٦ أشهر']], '12');
  const method = select(METHODS, 'نقدي');
  const note = h('input', { maxlength: 500 });
  const out = h('div', { class: 'card good small' });
  const err = h('p', { class: 'error', hidden: true });
  const preview = () => {
    try {
      const p = amount.getPiasters(); const r = parseRate(rateIn.value);
      const monthly = (p * r * 2n + 1_000_000n) / 2_000_000n;
      out.replaceChildren('الربح الشهري المتوقع: ', money(monthly), ' · لمدة الدورة: ', money(monthly * BigInt(tasfya.value)), ' · أول تصفية: ', dateText(addMonths(start.value, Number(tasfya.value))));
    } catch { out.replaceChildren('أدخل المبلغ والنسبة لرؤية الحساب.'); }
  };
  for (const el of [amount.input, rateIn, start, tasfya]) el.addEventListener('input', preview);
  preview();
  let ok = false;
  await dialog(`إيداع جديد — ${inv.name}`, h('div', {},
    field('المبلغ', amount), field('النسبة الشهرية %', h('div', {}, rateIn, rateChips)), field('تاريخ الإيداع', start),
    field('صرف الأرباح', payout), field('التصفية', tasfya), field('طريقة الاستلام', method), field('ملاحظة', note, 'اختياري'), out, err), [
    { label: 'رجوع', value: null },
    { label: 'متابعة', class: 'primary', validate: async () => {
      let p; try { p = amount.getPiasters(); parseRate(rateIn.value); } catch (e) { err.textContent = errorText(e.code ?? 'INVALID_AMOUNT'); err.hidden = false; return false; }
      const sure = await confirmBox('تأكيد الإيداع', [h('p', {}, 'سيتم تسجيل استلام ', money(p), ' من ', h('strong', {}, inv.name)), h('p', {}, 'بنسبة ', h('span', { class: 'num' }, rateIn.value + '%'), ' شهرياً، بداية من ', dateText(start.value), '.'), out.cloneNode(true)]);
      if (!sure) return false;
      try {
        const r = await api.post('/api/deposits', { investorId: inv.id, principal: p.toString(), ratePercent: rateIn.value, startDate: start.value, payout: payout.value, tasfyaMonths: Number(tasfya.value), method: method.value, note: note.value || null });
        toast(`تم تسجيل الإيداع. إيصال رقم ${r.receiptNo}`); ok = true; return true;
      } catch (e) { err.textContent = errorText(e.code); err.hidden = false; return false; }
    } },
  ]);
  return ok;
}

async function changeDialog(d, type) {
  const cur = d.currentCycle;
  const titles = { RATE: 'تغيير النسبة', WITHDRAW_PARTIAL: 'سحب جزئي من رأس المال', WITHDRAW_FULL: 'سحب كامل لرأس المال' };
  const rateIn = h('input', { class: 'amount', inputmode: 'decimal', placeholder: '3.2' });
  const amount = amountInput();
  const reason = h('textarea', { rows: 2, maxlength: 500 });
  const err = h('p', { class: 'error', hidden: true });
  let ok = false;
  await dialog(titles[type], h('div', {},
    card('warn small', 'يبدأ تنفيذ التغيير في نهاية الدورة الحالية بتاريخ ', h('strong', {}, dateText(cur.endDate)), '. الدورة الحالية لا تتغير.'),
    type === 'RATE' ? field('النسبة الجديدة %', rateIn) : null,
    type === 'WITHDRAW_PARTIAL' ? field('المبلغ المسحوب', amount, `رأس المال الحالي ${plainMoney(cur.principal)}`) : null,
    type === 'WITHDRAW_FULL' ? h('p', {}, 'سيتم رد كامل رأس المال ', money(cur.principal), ' وينتهي الإيداع بعد تصفية الدورة الحالية.') : null,
    field('السبب / الاتفاق', reason), err), [
    { label: 'رجوع', value: null },
    { label: 'جدولة', class: 'primary', validate: async () => {
      try {
        const body = { type, reason: reason.value };
        if (type === 'RATE') body.ratePercent = rateIn.value;
        if (type === 'WITHDRAW_PARTIAL') body.amount = amount.getPiasters().toString();
        await api.post(`/api/deposits/${d.id}/changes`, body);
        ok = true; toast('تمت الجدولة.'); return true;
      } catch (e) { err.textContent = errorText(e.code ?? 'INVALID_AMOUNT'); err.hidden = false; return false; }
    } },
  ]);
  return ok;
}

// ======================================================================== Payments
/** Pay one or several items in one atomic batch. One idempotency key per dialog: a double tap cannot pay twice. */
export async function payDialog(items, inv, { draft } = {}) {
  const idem = draft?.idem ?? crypto.randomUUID();
  const rows = items.map((it) => ({ it, amount: amountInput({ value: formatMoney(BigInt(it.amount)) }) }));
  const date = h('input', { type: 'date', value: draft?.businessDate ?? session.today, max: session.today });
  const method = select(METHODS, draft?.method ?? 'نقدي');
  const note = h('input', { maxlength: 500, value: draft?.note ?? '' });
  const err = h('p', { class: 'error', hidden: true });
  let done = null;
  const incoming = (k) => k === 'SETTLEMENT_REFUND';
  await dialog(items.some((i) => incoming(i.kind)) ? `استلام مبلغ — ${inv.name}` : `دفع — ${inv.name}`, h('div', {},
    rows.map(({ it, amount }) => field(it.label, amount, `المتبقي ${plainMoney(it.amount)}`)),
    field('تاريخ الدفع', date), field('الطريقة', method), field('ملاحظة', note, 'اختياري'), err), [
    { label: 'رجوع', value: null },
    { label: 'متابعة', class: 'primary', validate: async () => {
      let payload;
      try {
        payload = rows.map(({ it, amount }) => {
          const v = amount.getPiasters();
          if (v <= 0n) throw Object.assign(new Error(), { code: 'INVALID_AMOUNT' });
          if (v > BigInt(it.amount)) throw Object.assign(new Error(), { code: 'EXCEEDS_REMAINING' });
          return { kind: it.kind, depositId: it.depositId, cycleNo: it.cycleNo, installmentNo: it.installmentNo, termChangeId: it.termChangeId, amount: v.toString(), label: it.label };
        });
      } catch (e) { err.textContent = errorText(e.code); err.hidden = false; return false; }
      const total = payload.reduce((s, p) => s + BigInt(p.amount), 0n);
      const sure = await confirmBox('تأكيد العملية', [
        h('p', {}, incoming(items[0].kind) ? 'استلام ' : 'صرف ', h('strong', {}, money(total)), incoming(items[0].kind) ? ' من ' : ' إلى ', h('strong', {}, inv.name), ' بتاريخ ', dateText(date.value), '.'),
        h('ul', { class: 'small' }, payload.map((p) => h('li', {}, p.label, ': ', money(p.amount)))),
        h('p', { class: 'small muted' }, 'لا يمكن تعديل العملية بعد التسجيل، فقط إلغاؤها بحركة عكسية مع ذكر السبب.')]);
      if (!sure) return false;
      const body = { items: payload.map(({ label, ...p }) => p), businessDate: date.value, method: method.value, note: note.value || null };
      try {
        done = await api.post('/api/payments', body, idem);
        if (draft) await store.removeDraft(draft.id);
        return true;
      } catch (e) {
        if (e.code === 'OFFLINE' || e.code === 'NETWORK') {
          if (await confirmBox('لا يوجد اتصال', [h('p', {}, 'لم تُسجّل العملية. هل تريد حفظها كمسودة لتأكيدها عند عودة الاتصال؟')], { okLabel: 'حفظ كمسودة' })) {
            await store.saveDraft({ type: 'payment', investor: { id: inv.id, name: inv.name, phone: inv.phone }, items, businessDate: date.value, method: method.value, note: note.value, idem, total: total.toString() });
            toast('تم حفظ المسودة. أكّدها من شاشة المدفوعات عند الاتصال.');
            return true;
          }
          return false;
        }
        err.textContent = errorText(e.code); err.hidden = false; return false;
      }
    } },
  ]);
  if (done) {
    const receipts = done.entries.map((e) => e.receipt_no);
    const total = done.entries.reduce((s, e) => s + BigInt(e.amount), 0n);
    const msg = `السلام عليكم أ/ ${inv.name}،\nتم ${incoming(items[0].kind) ? 'استلام' : 'صرف'} مبلغ ${plainMoney(total)} بتاريخ ${dateText(date.value)}.\nرقم الإيصال: ${receipts.join('، ')}`;
    await dialog('تم التسجيل ✓', h('div', {}, h('p', {}, 'رقم الإيصال: ', receipts.map((n) => h('a', { href: `#/receipt/${n}` }, num(n), ' '))),
      inv.phone ? h('a', { class: 'btn block', href: whatsappLink(inv.phone, msg), target: '_blank', rel: 'noopener noreferrer' }, 'إرسال تأكيد عبر واتساب') : null));
  }
  return done;
}

export async function payments(root) {
  const r = await api.get('/api/due');
  const drafts = await store.listDrafts();
  const groups = new Map();
  for (const it of r.items) {
    if (it.category === 'TASFYA_PENDING') continue;
    const g = groups.get(it.investorId) ?? { name: it.investorName, phone: it.phone, id: it.investorId, items: [] };
    g.items.push(it); groups.set(it.investorId, g);
  }
  const dep = (it) => `إيداع ${formatMoney(BigInt(it.depositPrincipal))} (${dateText(it.depositStart)}) · `;
  const label = (it) => dep(it) + ({ PROFIT: `أرباح دورة ${it.cycleNo} قسط ${it.installmentNo}`, SETTLEMENT_PAYOUT: `فرق تصفية الدورة ${it.cycleNo}`, SETTLEMENT_REFUND: `استرداد فرق تصفية الدورة ${it.cycleNo}`, CAPITAL_OUT: 'رد رأس مال' })[it.kind];
  const toPay = (it) => ({ kind: it.kind, depositId: it.depositId, cycleNo: it.cycleNo, installmentNo: it.installmentNo, termChangeId: it.termChangeId, amount: it.amount, label: label(it) });
  const refresh = () => payments(root);
  const today = session.today;
  const overdue = (it) => it.dueDate <= today && !it.scheduled;
  const sections = [...groups.values()].map((g) => {
    const now = g.items.filter(overdue);
    const later = g.items.filter((i) => !overdue(i));
    const outItems = now.filter((i) => i.kind !== 'SETTLEMENT_REFUND');
    const inv = { id: g.id, name: g.name, phone: g.phone };
    return { g, now, el: card(now.length ? 'alert' : '',
      h('div', { class: 'row' }, h('a', { href: '#/investor/' + g.id }, h('strong', {}, g.name)), now.length ? money(now.reduce((s, i) => s + BigInt(i.amount), 0n)) : null),
      h('ul', { class: 'list small' }, [...now, ...later.slice(0, 3)].map((it) => h('li', { class: 'row' },
        h('span', {}, label(it), ' · ', dateText(it.dueDate), it.scheduled ? ' (مجدول)' : ''),
        h('span', {}, money(it.amount, { cls: it.kind === 'SETTLEMENT_REFUND' ? 'pos' : '' }), ' ',
          isAdmin() && !it.scheduled ? h('button', { class: 'small', onclick: () => payDialog([toPay(it)], inv).then(refresh) }, it.kind === 'SETTLEMENT_REFUND' ? 'استلام' : 'دفع') : null)))),
      isAdmin() && outItems.length > 1 ? h('button', { class: 'primary small', onclick: () => payDialog(outItems.map(toPay), inv).then(refresh) }, `دفع كل المستحق (${outItems.length})`) : null,
      g.phone && now.length ? h('a', { class: 'btn small', href: whatsappLink(g.phone, `السلام عليكم أ/ ${g.name}،\nنود إبلاغكم بأن المستحقات الحالية: ${plainMoney(now.filter((i) => i.kind !== 'SETTLEMENT_REFUND').reduce((s, i) => s + BigInt(i.amount), 0n))}.`), target: '_blank', rel: 'noopener noreferrer' }, 'واتساب') : null,
    ) };
  }).sort((a, b) => b.now.length - a.now.length);
  put(root, 
    h('h1', {}, 'المدفوعات'),
    drafts.length ? card('warn', h('strong', {}, `مسودات غير مؤكدة (${drafts.length})`), h('ul', { class: 'list small' }, drafts.map((d) => h('li', { class: 'row' },
      h('span', {}, d.investor.name, ' · ', money(d.total), ' · ', dateText(d.businessDate)),
      h('span', {}, h('button', { class: 'small primary', onclick: () => payDialog(d.items, d.investor, { draft: d }).then(refresh) }, 'تأكيد الآن'),
        h('button', { class: 'small ghost', onclick: async () => { if (await confirmBox('حذف المسودة', [h('p', {}, 'المسودة لم تُسجّل أصلاً. حذفها لا يؤثر على الحسابات.')])) { await store.removeDraft(d.id); refresh(); } } }, 'حذف')))))) : null,
    h('p', { class: 'muted small' }, 'المستحق الآن والمتأخر أولاً، ثم القادم خلال ٣ أشهر.'),
    sections.length ? sections.map((s) => s.el) : h('p', { class: 'empty' }, 'لا توجد مستحقات. 👍'),
    isAdmin() ? h('div', { class: 'actions' }, h('a', { class: 'btn', href: '#/cash' }, 'سجل النقدية (وارد/منصرف آخر)')) : null,
  );
}

// ======================================================================== Tasfya
export async function tasfya(root) {
  const r = await api.get('/api/tasfya');
  const awaiting = r.cycles.filter((c) => c.cycle.state === 'awaiting_tasfya');
  const soon = r.cycles.filter((c) => c.cycle.state === 'open' && c.cycle.endDate <= addMonths(session.today, 2)).sort((a, b) => a.cycle.endDate.localeCompare(b.cycle.endDate));
  const open = r.cycles.filter((c) => c.cycle.state === 'closed');
  const refresh = () => tasfya(root);
  const row = (c, action) => h('li', {},
    h('div', { class: 'row' }, h('a', { href: '#/investor/' + c.investorId }, h('strong', {}, c.investorName)), money(c.cycle.principal)),
    h('div', { class: 'small muted' }, 'الدورة ', num(c.cycle.no), ' · ', dateText(c.cycle.startDate), ' ← ', dateText(c.cycle.endDate), ' · ', rate(c.cycle.ratePpm), ' · المدفوع ', money(c.cycle.profitPaid), ' من ', money(c.cycle.ordinaryTotal)),
    action);
  put(root, 
    h('h1', {}, 'التصفية'),
    h('h2', {}, `تنتظر إدخال قيمة العمل (${awaiting.length})`),
    awaiting.length ? card('warn', h('ul', { class: 'list' }, awaiting.map((c) => row(c, isAdmin() ? h('button', { class: 'primary small', onclick: () => tasfyaDialog(c).then(refresh) }, 'إجراء التصفية') : null)))) : h('p', { class: 'empty' }, 'لا توجد تصفيات متأخرة.'),
    h('h2', {}, `فروق تصفية لم تُسوَّ بعد (${open.length})`),
    open.length ? card('', h('ul', { class: 'list' }, open.map((c) => row(c, h('div', { class: 'row' }, h('span', {}, BigInt(c.cycle.settlement.outstanding) > 0n ? 'مستحق للمستثمر: ' : 'مطلوب من المستثمر: ', money(BigInt(c.cycle.settlement.outstanding) < 0n ? -BigInt(c.cycle.settlement.outstanding) : c.cycle.settlement.outstanding)), h('a', { class: 'btn small', href: '#/investor/' + c.investorId }, 'تسوية'))))))
      : h('p', { class: 'empty' }, 'لا توجد.'),
    h('h2', {}, `قادمة خلال شهرين (${soon.length})`),
    soon.length ? card('', h('ul', { class: 'list' }, soon.map((c) => row(c, null)))) : h('p', { class: 'empty' }, 'لا توجد.'),
  );
}

function calcTable(f) {
  const tr = (l, v, cls = '') => h('tr', { class: cls }, h('td', {}, l), h('td', {}, v));
  return h('table', { class: 'calc' },
    tr('رأس مال الدورة', money(f.principal)), tr('النسبة الشهرية', rate(f.ratePpm)), tr('عدد الشهور', num(f.months)),
    tr('الربح العادي الشهري', money(f.ordinaryMonthly)), tr('الربح العادي للمدة', money(f.ordinaryTotal)),
    tr('قيمة العمل', money(f.workValue)), tr('الربح الشهري المعاد حسابه', money(f.monthlyRecalculated)), tr('الربح المعاد حسابه للمدة', money(f.recalculated)),
    tr('فرق التصفية النظري', money(f.theoretical, { sign: true })),
    tr('الأرباح المدفوعة فعلاً في الدورة', money(f.profitPaid)),
    BigInt(f.unpaidOrdinary) > 0n ? tr('أرباح عادية لم تُدفع (تدخل في التسوية)', money(f.unpaidOrdinary)) : null,
    tr(BigInt(f.settlement) > 0n ? 'الرصيد النهائي: تدفعه الشركة للمستثمر' : BigInt(f.settlement) < 0n ? 'الرصيد النهائي: يردّه المستثمر للشركة' : 'الرصيد النهائي: لا يوجد فرق', money(BigInt(f.settlement) < 0n ? -BigInt(f.settlement) : f.settlement), 'total'));
}

export async function tasfyaDialog(row) {
  const c = row.cycle;
  const work = amountInput({ placeholder: 'قيمة العمل الفعلية' });
  const out = h('div');
  const err = h('p', { class: 'error', hidden: true });
  const check = h('input', { type: 'checkbox', id: 'chk' });
  let figures = null, closed = false;
  const preview = async () => {
    err.hidden = true;
    try {
      const r = await api.post(`/api/cycles/${c.id}/preview`, { workValue: work.getPiasters().toString() });
      figures = r.figures; check.checked = false;
      out.replaceChildren(calcTable(figures), h('label', { class: 'row', for: 'chk' }, h('span', {}, 'راجعت الأرقام وأؤكد صحة قيمة العمل'), check));
    } catch (e) { figures = null; out.replaceChildren(); err.textContent = errorText(e.code ?? 'INVALID_AMOUNT'); err.hidden = false; }
  };
  await dialog(`تصفية الدورة ${c.no} — ${row.investorName}`, h('div', {},
    h('p', { class: 'small muted' }, dateText(c.startDate), ' ← ', dateText(c.endDate), ' · رأس المال ', money(c.principal), ' · ', rate(c.ratePpm)),
    field('قيمة العمل الفعلية لهذا الإيداع', work), h('button', { type: 'button', class: 'block', onclick: preview }, 'احسب'), out, err), [
    { label: 'رجوع', value: null },
    { label: 'إغلاق الدورة', class: 'primary', validate: async () => {
      if (!figures) { await preview(); return false; }
      if (!check.checked) { err.textContent = 'ضع علامة التأكيد بعد مراجعة الأرقام.'; err.hidden = false; return false; }
      try {
        await api.post(`/api/cycles/${c.id}/close`, { workValue: figures.workValue, expectedSettlement: figures.settlement });
        closed = true; return true;
      } catch (e) {
        if (e.code === 'FIGURES_CHANGED') { await preview(); }
        err.textContent = errorText(e.code); err.hidden = false; return false;
      }
    } },
  ]);
  if (closed) {
    await dialog('تمت التصفية ✓', h('div', {}, h('p', {}, 'أُغلقت الدورة وأصبحت محمية من التعديل، وفُتحت الدورة التالية تلقائياً.'),
      h('p', {}, 'سيتم عمل نسخة احتياطية متحقق منها خلال دقيقة. تحقق من حالتها في الإعدادات.'),
      h('a', { class: 'btn block', href: `#/closure/${row.investorId ?? ''}/${row.depositId}/${c.no}` }, 'طباعة ملخص التصفية')));
  }
}

// ======================================================================== Printable documents
function printHeader(title) {
  return frag(h('div', { class: 'row' }, h('div', {}, h('strong', {}, prefs.companyName || 'الشركة'), h('div', { class: 'small' }, title)), h('div', { class: 'small' }, 'تاريخ الطباعة: ', dateText(session.today))),
    h('div', { class: 'actions no-print' }, h('button', { class: 'primary', onclick: () => print() }, 'طباعة / حفظ PDF')));
}
export async function receipt(root, [n]) {
  const r = await api.get('/api/receipts/' + n);
  const e = r.entry;
  put(root, back(null),
    printHeader('إيصال'),
    card('', h('h1', {}, KIND[e.kind] ?? e.kind, ' — إيصال رقم ', num(e.receipt_no)),
      r.reversedBy ? card('alert', 'هذه العملية ملغاة بالإيصال رقم ', num(r.reversedBy)) : null,
      h('table', { class: 'calc' },
        h('tr', {}, h('td', {}, 'التاريخ'), h('td', {}, dateText(e.business_date))),
        e.investor_name ? h('tr', {}, h('td', {}, 'المستثمر'), h('td', {}, e.investor_name)) : null,
        ...r.batch.map((b) => h('tr', {}, h('td', {}, KIND[b.kind], b.cycle_no ? ` · دورة ${b.cycle_no}` : '', b.installment_no ? ` قسط ${b.installment_no}` : '', ' · إيصال ', num(b.receipt_no)), h('td', {}, money(b.amount)))),
        r.batch.length > 1 ? h('tr', { class: 'total' }, h('td', {}, 'الإجمالي'), h('td', {}, money(r.batch.reduce((s, b) => s + BigInt(b.amount), 0n)))) : null,
        e.method ? h('tr', {}, h('td', {}, 'الطريقة'), h('td', {}, e.method)) : null,
        e.note ? h('tr', {}, h('td', {}, 'ملاحظة'), h('td', {}, e.note)) : null,
        h('tr', {}, h('td', {}, 'سجّلها'), h('td', {}, e.by_name ?? '')),
        h('tr', {}, h('td', {}, 'وقت التسجيل'), h('td', {}, dateTimeText(e.created_at))),
      ),
      h('div', { class: 'sign print-only' }, h('div', {}, 'توقيع المستلم'), h('div', {}, 'توقيع المسؤول'))));
}
export async function statement(root, [id]) {
  const r = await api.get('/api/investors/' + id);
  put(root, back('#/investor/' + id), printHeader('كشف حساب مستثمر'),
    h('h1', {}, 'كشف حساب: ', r.investor.name),
    h('table', { class: 'calc' },
      h('tr', {}, h('td', {}, 'رأس المال النشط'), h('td', {}, money(r.totals.activePrincipal))),
      h('tr', {}, h('td', {}, 'الربح الشهري'), h('td', {}, money(r.totals.monthlyProfit))),
      h('tr', {}, h('td', {}, 'مستحق له'), h('td', {}, money(r.totals.owedToInvestor))),
      h('tr', {}, h('td', {}, 'مطلوب منه'), h('td', {}, money(r.totals.owedByInvestor)))),
    h('h2', {}, 'الإيداعات'),
    h('table', { class: 'calc small' }, r.deposits.map((d) => h('tr', {}, h('td', {}, dateText(d.startDate), ' · ', rate(d.ratePpm), ' · ', PAYOUT[d.payout], ' · ', DEPOSIT_STATUS[d.status]), h('td', {}, money(d.principal))))),
    h('h2', {}, 'الحركات'),
    h('table', { class: 'calc small' }, r.ledger.map((l) => h('tr', {}, h('td', {}, dateText(l.business_date), ' · ', KIND[l.kind], l.kind === 'REVERSAL' ? ` (${KIND[l.orig_kind]})` : '', ' · #', l.receipt_no, l.reversed ? ' · ملغاة' : ''), h('td', {}, money(l.amount))))),
    h('div', { class: 'sign print-only' }, h('div', {}, 'توقيع المستثمر'), h('div', {}, 'توقيع المسؤول')));
}
export async function closureSummary(root, [investorId, depositId, no]) {
  const r = await api.get('/api/investors/' + investorId);
  const d = r.deposits.find((x) => x.id === depositId);
  const c = d?.cycles.find((x) => String(x.no) === no);
  if (!c?.closure) { put(root, h('p', { class: 'empty' }, 'لا توجد تصفية مغلقة لهذه الدورة.')); return; }
  put(root, back('#/investor/' + investorId), printHeader('ملخص تصفية'),
    h('h1', {}, 'ملخص تصفية — ', r.investor.name),
    h('p', {}, 'إيداع بتاريخ ', dateText(d.startDate), ' · الدورة ', num(c.no), ': ', dateText(c.startDate), ' ← ', dateText(c.endDate)),
    calcTable(c.closure.figures),
    c.settlement ? h('p', {}, 'المسدّد من الفرق حتى الآن: ', money(BigInt(c.settlement.payouts) + BigInt(c.settlement.refunds)), ' · المتبقي: ', money(c.settlement.outstanding, { sign: true })) : null,
    h('p', { class: 'small muted' }, 'أُغلقت في ', dateTimeText(c.closure.createdAt)),
    h('div', { class: 'sign print-only' }, h('div', {}, 'توقيع المستثمر'), h('div', {}, 'توقيع المسؤول')));
}

// ======================================================================== Reports
export async function reports(root, params, query) {
  const today = session.today;
  const presets = [['month', 'هذا الشهر', today.slice(0, 8) + '01'], ['m6', 'آخر ٦ أشهر', addMonths(today, -6)], ['year', 'هذه السنة', today.slice(0, 5) + '01-01'], ['y1', 'آخر ١٢ شهراً', addMonths(today, -12)]];
  let preset = query.get('p') ?? 'month';
  const from = h('input', { type: 'date', value: (presets.find((p) => p[0] === preset) ?? presets[0])[2] });
  const to = h('input', { type: 'date', value: today });
  const out = h('div');
  const load = async () => {
    const [rep, fc] = await Promise.all([api.get(`/api/reports/period?from=${from.value}&to=${to.value}`), api.get('/api/forecast')]);
    const s = (k) => rep.sums[k] ?? '0';
    const H = fc.horizons;
    const keys = [['d7', '٧ أيام'], ['d30', '٣٠ يوماً'], ['d60', '٦٠ يوماً'], ['d90', '٩٠ يوماً'], ['m6', '٦ أشهر'], ['m12', '١٢ شهراً']];
    out.replaceChildren(
      card('', h('h2', {}, 'ملخص الفترة'), h('table', { class: 'calc' },
        ...['CAPITAL_IN', 'CAPITAL_OUT', 'PROFIT', 'SETTLEMENT_PAYOUT', 'SETTLEMENT_REFUND', 'CASH_IN', 'CASH_OUT'].map((k) => h('tr', {}, h('td', {}, KIND[k]), h('td', {}, money(s(k)))))),
        h('h3', {}, `تصفيات أُغلقت في الفترة (${rep.closures.length})`),
        h('ul', { class: 'list small' }, rep.closures.map((c) => h('li', { class: 'row' }, h('span', {}, c.investorName, ' · دورة ', num(c.cycleNo)), money(c.settlement, { sign: true }))))),
      card('', h('h2', {}, 'توقعات السيولة'),
        h('p', {}, 'السيولة المسجلة الآن: ', money(fc.cashBalance)),
        h('p', { class: 'small muted' }, 'المبالغ المطلوب استردادها لا تُحسب كسيولة متاحة حتى تُستلم فعلاً. نتائج التصفيات المستقبلية غير معروفة ولا تُقدّر.'),
        h('div', { class: 'small' }, keys.map(([k, l]) => h('details', {}, h('summary', { class: 'row' }, h('span', {}, 'خلال ', l), BigInt(H[k].shortfall) > 0n ? h('span', { class: 'tag red' }, 'عجز ', money(H[k].shortfall)) : money(H[k].cashAfter)),
          h('table', { class: 'calc' },
            h('tr', {}, h('td', {}, 'متأخرات واجبة الدفع'), h('td', {}, money(H[k].overdue))),
            h('tr', {}, h('td', {}, 'أرباح مستحقة الدفع'), h('td', {}, money(H[k].certainOut))),
            h('tr', {}, h('td', {}, 'فروق تصفية مستحقة للمستثمرين'), h('td', {}, money(H[k].settlementsPayable))),
            h('tr', {}, h('td', {}, 'رد رؤوس أموال'), h('td', {}, money(H[k].withdrawals))),
            h('tr', { class: 'total' }, h('td', {}, 'إجمالي الخارج'), h('td', {}, money(H[k].totalOut))),
            h('tr', {}, h('td', {}, 'السيولة بعدها'), h('td', {}, money(H[k].cashAfter, { sign: true }))),
            h('tr', {}, h('td', {}, 'مبالغ مؤكدة مطلوب استردادها (غير محسوبة)'), h('td', {}, money(H[k].refundsReceivable))),
            h('tr', {}, h('td', {}, 'تصفيات لم تُحدد نتيجتها بعد'), h('td', {}, num(H[k].tasfyaPendingCount))))))),
        h('p', { class: 'small' }, 'أرباح مستحقة غير واجبة الدفع بعد (صرف سنوي): ', money(fc.accruedNotDue))),
      card('', h('h2', {}, 'تصدير'), h('p', { class: 'small muted' }, 'ملف Excel ‏(xlsx) من اليمين لليسار. يُسجَّل كل تصدير في سجل التعديلات.'),
        h('div', { class: 'actions' }, h('button', { onclick: () => exportXlsx('ledger') }, 'كل الحركات'), h('button', { onclick: () => exportXlsx('investors') }, 'المستثمرون والأرصدة'), h('button', { onclick: () => exportXlsx('due') }, 'المستحقات'))),
      isAdmin() ? card('', h('h2', {}, 'استيراد'), h('p', { class: 'small muted' }, 'إدخال المستثمرين والإيداعات الحالية من ملف Excel، مع معاينة قبل الحفظ.'), h('div', { class: 'actions' }, h('button', { onclick: () => go('#/import') }, 'استيراد من Excel'))) : null,
    );
  };
  const presetBox = h('div');
  const renderPresets = () => presetBox.replaceChildren(chips(presets.map(([k, l]) => [k, l]), preset, (k) => { preset = k; from.value = presets.find((p) => p[0] === k)[2]; to.value = today; renderPresets(); load().catch(showError); }));
  renderPresets();
  from.addEventListener('change', () => load().catch(showError)); to.addEventListener('change', () => load().catch(showError));
  put(root, h('h1', {}, 'التقارير'), presetBox, h('div', { class: 'grid' }, field('من', from), field('إلى', to)), out,
    h('div', { class: 'actions' }, h('a', { class: 'btn', href: '#/cash' }, 'سجل النقدية'), h('a', { class: 'btn', href: '#/audit' }, 'سجل التعديلات')));
  await load();
}

async function exportXlsx(what) {
  try {
    await api.post('/api/export-log', { what });
    // amounts as exact decimal text taken from BigInt piasters, written as numeric cells
    const E = (p) => ({ money: formatMoney(BigInt(p ?? 0)).replace(/,/g, '') });
    const I = (n) => (n == null || n === '' ? '' : { int: n });
    let rows, title;
    if (what === 'ledger') {
      const r = await api.get('/api/cash');
      title = 'الحركات';
      rows = [['رقم الإيصال', 'التاريخ', 'النوع', 'المستثمر', 'المبلغ', 'الأثر على النقدية', 'الرصيد', 'ملغاة', 'ملاحظة'], ...r.entries.map((e) => [I(e.receipt_no), e.business_date, KIND[e.kind] + (e.kind === 'REVERSAL' ? ` (${KIND[e.orig_kind]})` : ''), e.investor_name ?? '', E(e.amount), E(e.signed), E(e.balance), e.reversed ? 'نعم' : '', e.note ?? ''])];
    } else if (what === 'investors') {
      const r = await api.get('/api/investors?status=all');
      title = 'المستثمرون';
      rows = [['الاسم', 'الهاتف', 'رأس المال النشط', 'الربح الشهري', 'متأخر', 'مستحق له', 'مطلوب منه', 'مؤرشف'], ...r.investors.map((i) => [i.name, i.phone ?? '', E(i.totals.activePrincipal), E(i.totals.monthlyProfit), E(i.totals.dueNow), E(i.totals.owedToInvestor), E(i.totals.owedByInvestor), i.archived_at ? 'نعم' : ''])];
    } else {
      const r = await api.get('/api/due');
      title = 'المستحقات';
      rows = [['المستثمر', 'الهاتف', 'النوع', 'الدورة', 'القسط', 'تاريخ الاستحقاق', 'المبلغ'], ...r.items.filter((i) => i.category !== 'TASFYA_PENDING').map((i) => [i.investorName, i.phone ?? '', KIND[i.kind], I(i.cycleNo), I(i.installmentNo), i.dueDate, E(i.amount)])];
    }
    const blob = new Blob([buildXlsx(title, rows)], { type: XLSX_MIME });
    const a = h('a', { href: URL.createObjectURL(blob), download: `${what}-${session.today}.xlsx` });
    document.body.append(a); a.click(); a.remove();
  } catch (e) { showError(e); }
}

export async function cash(root) {
  const r = await api.get('/api/cash');
  const refresh = () => cash(root);
  const add = async (kind) => {
    const amount = amountInput(); const date = h('input', { type: 'date', value: session.today, max: session.today }); const note = h('input', { maxlength: 500, placeholder: 'مثال: رصيد افتتاحي، مصروفات…' });
    const err = h('p', { class: 'error', hidden: true });
    await dialog(kind === 'CASH_IN' ? 'وارد نقدي' : 'منصرف نقدي', h('div', {}, field('المبلغ', amount), field('التاريخ', date), field('الوصف', note), err), [
      { label: 'رجوع', value: null },
      { label: 'تسجيل', class: 'primary', validate: async () => {
        try { await api.post('/api/cash', { kind, amount: amount.getPiasters().toString(), businessDate: date.value, note: note.value }); return true; }
        catch (e) { err.textContent = errorText(e.code ?? 'INVALID_AMOUNT'); err.hidden = false; return false; }
      } }]);
    refresh();
  };
  put(root, back('#/reports', 'التقارير'), h('h1', {}, 'سجل النقدية'),
    card(BigInt(r.balance) < 0n ? 'alert' : 'good', h('div', { class: 'row' }, h('strong', {}, 'الرصيد المسجل'), money(r.balance))),
    h('p', { class: 'small muted' }, 'كل الحركات (إيداعات، مدفوعات، استردادات) تظهر هنا تلقائياً. استخدم الوارد/المنصرف الآخر للرصيد الافتتاحي أو الحركات غير المرتبطة بمستثمر.'),
    isAdmin() ? h('div', { class: 'actions' }, h('button', { onclick: () => add('CASH_IN') }, '+ وارد آخر'), h('button', { onclick: () => add('CASH_OUT') }, '− منصرف آخر')) : null,
    card('', h('ul', { class: 'list small' }, r.entries.slice().reverse().slice(0, 300).map((e) => h('li', {},
      h('div', { class: 'row' }, h('span', {}, KIND[e.kind], e.kind === 'REVERSAL' ? ` (${KIND[e.orig_kind]})` : '', e.investor_name ? ' · ' + e.investor_name : ''), money(e.signed, { sign: true, cls: e.reversed ? 'muted' : '' })),
      h('div', { class: 'row muted' }, h('span', {}, dateText(e.business_date), ' · #', e.receipt_no, e.note ? ' · ' + e.note : ''), h('span', {}, 'الرصيد ', money(e.balance))))))));
}

export async function audit(root, params, query) {
  const investorId = query.get('investor');
  const list = h('ul', { class: 'list small' });
  let last = null;
  const more = h('button', { class: 'block' }, 'المزيد');
  const load = async () => {
    const r = await api.get(`/api/audit?${investorId ? 'investor=' + investorId + '&' : ''}${last ? 'before=' + last : ''}`);
    for (const e of r.entries) {
      last = e.seq;
      const what = e.action === 'CREATE' ? (ENTITY[e.entity_type] ?? e.entity_type) : (AUDIT_ACTION[e.action] ?? e.action);
      list.append(h('li', {}, h('div', { class: 'row' }, h('strong', {}, what), h('span', { class: 'muted' }, dateTimeText(e.at))),
        h('div', { class: 'muted' }, e.display_name ?? (e.user_id === 'system' ? 'النظام' : e.user_id ?? '—'), e.device ? ' · ' + e.device : '', ' · #', e.seq),
        e.reason ? h('div', {}, 'السبب: ', e.reason) : null,
        e.before_json || e.after_json ? h('details', {}, h('summary', {}, 'التفاصيل'), e.before_json ? h('pre', { class: 'num small' }, 'قبل: ', e.before_json) : null, e.after_json ? h('pre', { class: 'num small' }, 'بعد: ', e.after_json) : null) : null));
    }
    more.hidden = r.entries.length < 100;
  };
  more.addEventListener('click', () => load().catch(showError));
  const integrity = h('div');
  put(root, back(investorId ? '#/investor/' + investorId : '#/reports'), h('h1', {}, 'سجل التعديلات'),
    h('p', { class: 'small muted' }, 'سجل لا يمكن تعديله أو حذفه. كل سطر مرتبط بالسابق بختم تشفيري، فأي تلاعب يُكتشف.'),
    h('button', { onclick: async () => {
      integrity.replaceChildren('جارٍ الفحص…');
      try { const r = await api.get('/api/integrity'); const ok = r.chain.ok && r.rows.ok && r.sqlite === 'ok';
        integrity.replaceChildren(card(ok ? 'good' : 'alert', ok ? `✓ السجل سليم (${r.chain.count} سطر)` : `✗ تم اكتشاف مشكلة: ${[...r.chain.problems, ...r.rows.problems].length} — تواصل مع المسؤول التقني فوراً`));
      } catch (e) { showError(e); }
    } }, 'فحص سلامة السجلات'), integrity, card('', list), more);
  await load();
}

// ======================================================================== Settings
export async function settings(root) {
  const [sess, bk, st] = await Promise.all([api.get('/api/sessions'), api.get('/api/backup'), api.get('/api/settings')]);
  const b = bk.status;
  const refresh = () => settings(root);
  put(root, h('h1', {}, 'الإعدادات'),
    card('', h('div', { class: 'row' }, h('div', {}, h('strong', {}, session.user.displayName), h('div', { class: 'small muted' }, session.user.username, ' · ', session.user.role === 'admin' ? 'مسؤول' : 'اطلاع فقط')),
      h('button', { class: 'small', onclick: () => { store.lock(); location.reload(); } }, 'قفل الآن'))),
    h('h2', {}, 'النسخ الاحتياطي'),
    card(b?.healthy ? 'good' : 'alert',
      h('p', {}, b?.lastSuccess ? ['آخر نسخة ناجحة ومتحقق منها: ', h('strong', {}, dateTimeText(b.lastSuccess.at))] : 'لا توجد نسخة ناجحة بعد.'),
      b?.lastFailure ? h('p', { class: 'small' }, 'آخر فشل: ', dateTimeText(b.lastFailure.at), ' — ', b.lastFailure.error) : null,
      h('p', { class: 'small' }, b?.offsiteSync ? (b.offsiteSync.ok ? `النسخة الخارجية المستقلة: ✓ (آخر رفع ${dateTimeText(b.offsiteSync.at)})` : '⚠ النسخة الخارجية المستقلة لم تُرفع' + (b.offsiteSync.at ? ` منذ ${dateTimeText(b.offsiteSync.at)}` : '') + ` — ${OFFSITE_ERRORS[b.offsiteSync.error] ?? b.offsiteSync.error}`) : b?.offsiteConfigured ? (b.lastSuccess?.offsite === 'ok' ? 'النسخة الخارجية المستقلة: ✓' : 'النسخة الخارجية المستقلة: ⚠ ' + (b.lastSuccess?.offsite ?? 'غير معروفة')) : '⚠ لم يتم إعداد نسخة خارجية مستقلة على الخادم بعد.'),
      isAdmin() ? h('button', { class: 'small', onclick: async (ev) => { ev.target.disabled = true; try { const r = await api.post('/api/backup', {}); toast(r.result.error ? 'فشل النسخ: ' + r.result.error : 'تمت النسخة والتحقق منها ✓'); } catch (e) { showError(e); } refresh(); } }, 'نسخة احتياطية الآن') : null),
    h('h2', {}, 'الأجهزة والجلسات'),
    card('', h('p', { class: 'small muted' }, 'إذا فُقد هاتف، ألغِ جلسته فوراً من هنا (من الهاتف الآخر).'),
      h('ul', { class: 'list small' }, sess.sessions.filter((s) => !s.revoked_at && new Date(s.expires_at) > new Date()).map((s) => h('li', { class: 'row' },
        h('span', {}, h('strong', {}, s.device_label), ' · ', s.display_name, s.current ? ' (هذا الجهاز)' : '', h('br'), h('span', { class: 'muted' }, 'آخر نشاط ', dateTimeText(s.last_seen_at))),
        isAdmin() && !s.current ? h('button', { class: 'small danger', onclick: async () => {
          if (!(await confirmBox('إلغاء الجلسة', [h('p', {}, 'سيتم تسجيل خروج "', s.device_label, '" فوراً.')], { danger: true, okLabel: 'إلغاء الجلسة' }))) return;
          try { await api.post(`/api/sessions/${s.id}/revoke`, { reason: 'إلغاء من الإعدادات' }); refresh(); } catch (e) { showError(e); }
        } }, 'إلغاء') : null)))),
    h('h2', {}, 'الأمان'),
    h('div', { class: 'actions' }, h('button', { onclick: changePinDialog }, 'تغيير رمز PIN'), h('button', { onclick: changePasswordDialog }, 'تغيير كلمة المرور')),
    h('h2', {}, 'العرض'),
    card('', displaySettings(st.settings, refresh)),
    h('div', { class: 'actions' },
      h('button', { onclick: async () => { try { await api.post('/api/auth/logout', {}); } catch {} await store.wipe(); location.reload(); } }, 'تسجيل الخروج من هذا الجهاز')),
    h('p', { class: 'small muted' }, 'الإصدار 0.5.0'));
}
function displaySettings(s, refresh) {
  const currency = h('input', { value: s.currency ?? 'ج.م', maxlength: 8 });
  const company = h('input', { value: s.companyName ?? '', maxlength: 80 });
  const digits = select([['latn', 'أرقام 123'], ['arab', 'أرقام ١٢٣']], s.digits ?? 'latn');
  return h('div', {}, field('اسم الشركة (للإيصالات)', company), field('رمز العملة', currency), field('شكل الأرقام', digits),
    isAdmin() ? h('button', { class: 'small primary', onclick: async () => { try { await api.patch('/api/settings', { currency: currency.value, companyName: company.value, digits: digits.value }); Object.assign(prefs, { currency: currency.value, companyName: company.value, digits: digits.value }); toast('تم الحفظ.'); refresh(); } catch (e) { showError(e); } } }, 'حفظ') : null);
}
async function changePinDialog() {
  const p1 = h('input', { class: 'pin', inputmode: 'numeric', type: 'password', maxlength: 12, autocomplete: 'off' });
  const p2 = h('input', { class: 'pin', inputmode: 'numeric', type: 'password', maxlength: 12, autocomplete: 'off' });
  const err = h('p', { class: 'error', hidden: true });
  await dialog('تغيير رمز PIN', h('div', {}, field('الرمز الجديد', p1, '٦ أرقام على الأقل'), field('تأكيد الرمز', p2), err), [
    { label: 'رجوع', value: null },
    { label: 'حفظ', class: 'primary', validate: async () => {
      if (!/^\d{6,12}$/.test(p1.value)) { err.textContent = 'الرمز يجب أن يكون ٦ أرقام على الأقل.'; err.hidden = false; return false; }
      if (p1.value !== p2.value) { err.textContent = 'الرمزان غير متطابقين.'; err.hidden = false; return false; }
      await store.changePin(p1.value); toast('تم تغيير الرمز.'); return true;
    } }]);
}
async function changePasswordDialog() {
  const cur = h('input', { type: 'password', autocomplete: 'current-password' }); const nw = h('input', { type: 'password', autocomplete: 'new-password' }); const code = h('input', { class: 'pin', inputmode: 'numeric', maxlength: 6, autocomplete: 'one-time-code' });
  const err = h('p', { class: 'error', hidden: true });
  await dialog('تغيير كلمة المرور', h('div', {}, field('كلمة المرور الحالية', cur), field('كلمة المرور الجديدة', nw, '١٠ أحرف على الأقل'), field('رمز التحقق من تطبيق المصادقة', code), err), [
    { label: 'رجوع', value: null },
    { label: 'تغيير', class: 'primary', validate: async () => {
      try { await api.post('/api/auth/password', { currentPassword: cur.value, newPassword: nw.value, totp: code.value }); toast('تم التغيير. أُلغيت الجلسات الأخرى.'); return true; }
      catch (e) { err.textContent = errorText(e.code); err.hidden = false; return false; }
    } }]);
}
