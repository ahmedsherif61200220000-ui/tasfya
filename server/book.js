// Reading side: loads the records in a handful of queries and derives every figure from them in memory.
import { compareDates, addMonths, addDays, isValidDate, todayIn } from '../shared/dates.js';
import { monthlyProfit } from '../shared/money.js';
import {
  buildCycles, cycleOrdinary, cycleInstallments, installmentStatus, settlementOutstanding, accruedToDate, principalAfter,
  expenseMonths, liquidityForecast, CASH_SIGN, DEFAULT_PAYOUT_DAY,
} from '../shared/accounting.js';

export class AppError extends Error {
  constructor(code, status = 400, details) { super(code); this.code = code; this.status = status; this.details = details; }
}
export const fail = (code, status = 400, details) => { throw new AppError(code, status, details); };

/** Business (Cairo) date of a stored UTC timestamp. */
export const businessDateOf = (ctx, iso) => todayIn(ctx.tz, new Date(iso));
const NOT_REVERSED = 'NOT EXISTS (SELECT 1 FROM tasfya.ledger r WHERE r.reversal_of = l.id)';

export async function getSettings(ctx) {
  return Object.fromEntries((await ctx.q.all('SELECT key, value FROM tasfya.settings')).map((r) => [r.key, r.value]));
}
export async function getInvestorRow(ctx, id) {
  return (await ctx.q.get('SELECT * FROM tasfya.investors WHERE id = $1', id)) ?? fail('NOT_FOUND', 404);
}

/**
 * Deposits with their active rate changes, withdrawals, Tasfya closures and net payments.
 * Filter by investor or deposit, or load everything.
 */
export async function loadBook(ctx, { investorId = null, depositId = null } = {}) {
  const only = '($1::text IS NULL OR d.investor_id = $1) AND ($2::text IS NULL OR d.id = $2)';
  const args = [investorId, depositId];
  const [settings, deps, rates, wds, cls, paid] = await Promise.all([
    getSettings(ctx),
    ctx.q.all(`SELECT d.*, c.reason AS cancel_reason FROM tasfya.deposits d LEFT JOIN tasfya.deposit_cancellations c ON c.deposit_id = d.id WHERE ${only} ORDER BY d.start_date, d.created_at, d.id`, ...args),
    ctx.q.all(`SELECT t.* FROM tasfya.rate_changes t JOIN tasfya.deposits d ON d.id = t.deposit_id WHERE ${only} AND NOT EXISTS (SELECT 1 FROM tasfya.rate_change_cancellations x WHERE x.rate_change_id = t.id) ORDER BY t.effective_cycle_no`, ...args),
    ctx.q.all(`SELECT w.* FROM tasfya.withdrawals w JOIN tasfya.deposits d ON d.id = w.deposit_id WHERE ${only} AND NOT EXISTS (SELECT 1 FROM tasfya.withdrawal_cancellations x WHERE x.withdrawal_id = w.id) ORDER BY w.business_date, w.created_at`, ...args),
    ctx.q.all(`SELECT c.* FROM tasfya.closures c JOIN tasfya.deposits d ON d.id = c.deposit_id WHERE ${only} AND NOT EXISTS (SELECT 1 FROM tasfya.closure_reversals x WHERE x.closure_id = c.id)`, ...args),
    ctx.q.all(`SELECT l.deposit_id, l.cycle_no, l.kind, l.installment_no, SUM(l.amount)::bigint AS s FROM tasfya.ledger l JOIN tasfya.deposits d ON d.id = l.deposit_id
      WHERE ${only} AND l.kind IN ('PROFIT','SETTLEMENT_PAYOUT','SETTLEMENT_REFUND') AND ${NOT_REVERSED} GROUP BY 1, 2, 3, 4`, ...args),
  ]);
  const byId = new Map(deps.map((r) => [r.id, {
    id: r.id, investorId: r.investor_id, principal: r.principal, ratePpm: r.rate_ppm, startDate: r.start_date, payout: r.payout, tasfyaMonths: Number(r.tasfya_months),
    note: r.note, createdAt: r.created_at, createdBy: r.created_by, cancelled: r.cancel_reason != null, cancelReason: r.cancel_reason ?? null,
    rateChanges: [], withdrawals: [], closures: new Map(), paid: new Map(), moves: new Map(),
  }]));
  for (const r of rates) byId.get(r.deposit_id).rateChanges.push({ id: r.id, effectiveCycleNo: Number(r.effective_cycle_no), ratePpm: r.rate_ppm, reason: r.reason, createdAt: r.created_at });
  for (const r of wds) byId.get(r.deposit_id).withdrawals.push({ id: r.id, type: r.type, amount: r.amount, date: r.business_date, reason: r.reason, createdAt: r.created_at });
  for (const r of cls) byId.get(r.deposit_id).closures.set(Number(r.cycle_no), { id: r.id, workValue: r.work_value, settlement: r.settlement, figures: JSON.parse(r.figures_json), createdAt: r.created_at, createdBy: r.created_by });
  for (const r of paid) {
    const d = byId.get(r.deposit_id), no = Number(r.cycle_no);
    if (r.kind === 'PROFIT') paidMap(d, no).set(Number(r.installment_no), r.s);
    else movesOf(d, no)[r.kind === 'SETTLEMENT_PAYOUT' ? 'payouts' : 'refunds'] = r.s;
  }
  return { settings, payoutDay: Number(settings.payoutDay ?? DEFAULT_PAYOUT_DAY), deposits: [...byId.values()], byId };
}
export const paidMap = (d, no) => { if (!d.paid.has(no)) d.paid.set(no, new Map()); return d.paid.get(no); };
export const movesOf = (d, no) => { if (!d.moves.has(no)) d.moves.set(no, { payouts: 0n, refunds: 0n }); return d.moves.get(no); };
export const sumOf = (m) => [...m.values()].reduce((s, x) => s + x, 0n);
export const cyclesOf = (ctx, d, until = ctx.today) => buildCycles(d, { rateChanges: d.rateChanges, withdrawals: d.withdrawals, until });

export function depositStatus(ctx, d) {
  if (d.cancelled) return 'cancelled';
  if (d.withdrawals.some((w) => w.type === 'FULL')) return 'ended';
  return compareDates(d.startDate, ctx.today) > 0 ? 'scheduled' : 'active';
}
function cycleView(ctx, book, d, c) {
  const closure = d.closures.get(c.no) ?? null;
  const paid = d.paid.get(c.no) ?? new Map();
  const ord = cycleOrdinary(c);
  const ended = compareDates(c.endDate, ctx.today) <= 0;
  let settlement = null;
  if (closure) {
    const { payouts, refunds } = movesOf(d, c.no);
    settlement = { amount: closure.settlement, payouts, refunds, outstanding: settlementOutstanding(closure.settlement, payouts, refunds) };
  }
  const { monthPrincipals, ...rest } = c;
  return {
    ...rest, ordinaryMonthly: ord.monthly, ordinaryTotal: ord.total, profitPaid: sumOf(paid),
    state: closure ? 'closed' : c.cut ? 'withdrawn' : ended ? 'awaiting_tasfya' : compareDates(c.startDate, ctx.today) > 0 ? 'future' : 'open',
    accrued: accruedToDate(c, ctx.today),
    installments: closure ? [] : installmentStatus(cycleInstallments(c, d, book.payoutDay), paid, ctx.today),
    closure, settlement,
  };
}
export function depositView(ctx, book, d, until = ctx.today) {
  const status = depositStatus(ctx, d);
  const cycles = cyclesOf(ctx, d, until).map((c) => cycleView(ctx, book, d, c));
  const now = cycles.filter((c, i) => i === 0 || compareDates(c.startDate, ctx.today) <= 0);
  const current = status === 'cancelled' ? null : now.at(-1);
  const capital = status === 'active' ? principalAfter(d, d.withdrawals) : 0n;
  const { closures, paid, moves, ...rest } = d;
  return { ...rest, status, cycles, currentCycle: current, activePrincipal: capital, monthlyProfit: capital ? monthlyProfit(capital, current.ratePpm) : 0n };
}

function totalsOf(deposits) {
  const t = { activePrincipal: 0n, monthlyProfit: 0n, dueNow: 0n, owedToInvestor: 0n, owedByInvestor: 0n };
  for (const d of deposits) {
    if (d.status === 'cancelled') continue;
    t.activePrincipal += d.activePrincipal; t.monthlyProfit += d.monthlyProfit;
    for (const c of d.cycles) {
      for (const i of c.installments) if (i.status.includes('overdue')) t.dueNow += i.remaining;
      const o = c.settlement?.outstanding ?? 0n;
      if (o > 0n) t.owedToInvestor += o; else t.owedByInvestor -= o;
    }
  }
  t.owedToInvestor += t.dueNow;
  return t;
}
export async function investorSnapshot(ctx, investorId) {
  const investor = await getInvestorRow(ctx, investorId);
  const book = await loadBook(ctx, { investorId });
  const deposits = book.deposits.map((d) => depositView(ctx, book, d));
  return { investor, deposits, totals: totalsOf(deposits), payoutDay: book.payoutDay };
}
/** Names are encrypted: searching and sorting by name happen on the phone. */
export async function listInvestors(ctx, { status } = {}) {
  const [rows, book] = await Promise.all([ctx.q.all('SELECT * FROM tasfya.investors ORDER BY created_at, id'), loadBook(ctx)]);
  const views = new Map();
  for (const d of book.deposits) { if (!views.has(d.investorId)) views.set(d.investorId, []); views.get(d.investorId).push(depositView(ctx, book, d)); }
  return rows.filter((r) => status === 'all' || !!r.archived_at === (status === 'archived')).map((r) => {
    const v = views.get(r.id) ?? [];
    return { ...r, totals: totalsOf(v), depositCount: v.filter((d) => d.status !== 'cancelled').length };
  });
}

// ---------------------------------------------------------------- fixed monthly expenses
export const mapExpense = (r) => ({ id: r.id, name: r.name, notes: r.notes, amount: r.amount, startMonth: r.start_month, endMonth: r.end_month, version: r.version });
export async function loadExpenses(ctx, id = null) {
  const [rows, paid] = await Promise.all([
    ctx.q.all('SELECT * FROM tasfya.fixed_expenses WHERE ($1::text IS NULL OR id = $1) ORDER BY created_at, id', id),
    ctx.q.all(`SELECT l.expense_id, l.period, l.amount FROM tasfya.ledger l WHERE l.kind = 'EXPENSE' AND ($1::text IS NULL OR l.expense_id = $1) AND ${NOT_REVERSED}`, id),
  ]);
  const list = rows.map((r) => ({ ...mapExpense(r), paid: new Map() }));
  const byId = new Map(list.map((e) => [e.id, e]));
  for (const p of paid) byId.get(p.expense_id).paid.set(p.period, p.amount);
  return list;
}
export async function listExpenses(ctx) {
  const payoutDay = Number((await getSettings(ctx)).payoutDay ?? DEFAULT_PAYOUT_DAY);
  return (await loadExpenses(ctx)).map(({ paid, ...e }) => {
    const months = expenseMonths(e, paid, { until: ctx.today, today: ctx.today, payoutDay });
    return { ...e, active: !e.endMonth || e.endMonth >= ctx.today.slice(0, 7), unpaid: months.filter((m) => m.status !== 'paid'), paidTotal: sumOf(paid), lastPaid: [...paid.keys()].sort().at(-1) ?? null };
  });
}

// ---------------------------------------------------------------- portfolio
export async function portfolio(ctx, until = ctx.today) {
  const [names, book, expenses, cash] = await Promise.all([ctx.q.all('SELECT id, name, phone FROM tasfya.investors'), loadBook(ctx), loadExpenses(ctx), cashBalance(ctx)]);
  const investors = new Map(names.map((r) => [r.id, r]));
  return { book, expenses, cash, payoutDay: book.payoutDay, deposits: book.deposits.map((d) => ({ ...depositView(ctx, book, d, until), investor: investors.get(d.investorId) })) };
}
const SIGNED = "CASE WHEN l.kind = 'REVERSAL' THEN o.kind ELSE l.kind END";
export async function cashBalance(ctx) {
  let bal = 0n;
  for (const r of await ctx.q.all(`SELECT ${SIGNED} AS kind, l.kind = 'REVERSAL' AS rev, SUM(l.amount)::bigint AS s FROM tasfya.ledger l LEFT JOIN tasfya.ledger o ON o.id = l.reversal_of GROUP BY 1, 2`)) bal += (r.rev ? -1n : 1n) * CASH_SIGN[r.kind] * r.s;
  return bal;
}

/** Everything owed / receivable up to the horizon, for the payments screen and the forecast. */
export async function obligations(ctx, horizonMonths) {
  const end = addMonths(ctx.today, horizonMonths);
  const pf = await portfolio(ctx, end);
  const items = [];
  for (const d of pf.deposits) {
    if (d.status === 'cancelled') continue;
    const who = { investorId: d.investorId, investorName: d.investor.name, phone: d.investor.phone, depositId: d.id, depositPrincipal: d.principal, depositStart: d.startDate, payout: d.payout };
    for (const c of d.cycles) {
      const projected = compareDates(c.startDate, ctx.today) > 0 && c.no > 1;
      for (const i of c.installments) if (i.remaining > 0n && compareDates(i.dueDate, end) <= 0) items.push({ ...who, category: 'PROFIT_DUE', kind: 'PROFIT', projected, cycleNo: c.no, installmentNo: i.no, period: i.period, dueDate: i.dueDate, amount: i.remaining, status: i.status });
      if (!c.closure && !c.cut && compareDates(c.endDate, end) <= 0) items.push({ ...who, category: 'TASFYA_PENDING', projected, cycleNo: c.no, dueDate: c.endDate, amount: 0n, overdue: c.state === 'awaiting_tasfya' });
      const o = c.settlement?.outstanding ?? 0n;
      if (o !== 0n) items.push({ ...who, category: o > 0n ? 'SETTLEMENT_PAYABLE' : 'REFUND_RECEIVABLE', kind: o > 0n ? 'SETTLEMENT_PAYOUT' : 'SETTLEMENT_REFUND', cycleNo: c.no, dueDate: businessDateOf(ctx, c.closure.createdAt), amount: o > 0n ? o : -o });
    }
  }
  for (const e of pf.expenses) for (const m of expenseMonths(e, e.paid, { until: end, today: ctx.today, payoutDay: pf.payoutDay })) {
    if (m.status !== 'paid' && compareDates(m.dueDate, end) <= 0) items.push({ category: 'EXPENSE_DUE', kind: 'EXPENSE', expenseId: e.id, expenseName: e.name, period: m.period, dueDate: m.dueDate, amount: m.amount, status: m.status });
  }
  return { pf, items: items.sort((a, b) => compareDates(a.dueDate, b.dueDate)) };
}

export async function forecast(ctx) {
  const { pf, items } = await obligations(ctx, 12);
  let accruedNotDue = 0n;
  for (const d of pf.deposits) for (const c of d.cycles) {
    if (d.status === 'cancelled' || c.closure) continue;
    const due = c.installments.filter((i) => compareDates(i.dueDate, ctx.today) <= 0).reduce((s, i) => s + i.amount, 0n);
    if (c.accrued > due) accruedNotDue += c.accrued - due;
  }
  return { ...liquidityForecast(items, pf.cash, ctx.today), accruedNotDue };
}

export async function dashboard(ctx) {
  const { pf, items } = await obligations(ctx, 2);
  const active = pf.deposits.filter((d) => d.status === 'active');
  const in7 = addDays(ctx.today, 7), in30 = addDays(ctx.today, 30);
  const sum = (arr) => arr.reduce((s, x) => s + x.amount, 0n);
  const group = (arr) => ({ amount: sum(arr), count: arr.length });
  const isDue = (i) => compareDates(i.dueDate, ctx.today) <= 0;
  const profit = items.filter((i) => i.category === 'PROFIT_DUE'), expense = items.filter((i) => i.category === 'EXPENSE_DUE'), tasfya = items.filter((i) => i.category === 'TASFYA_PENDING');
  const thisMonth = ctx.today.slice(0, 7);
  return {
    today: ctx.today, payoutDay: pf.payoutDay, cash: pf.cash,
    activeCapital: active.reduce((s, d) => s + d.activePrincipal, 0n),
    monthlyProfit: active.reduce((s, d) => s + d.monthlyProfit, 0n),
    monthlyExpenses: pf.expenses.filter((e) => e.startMonth <= thisMonth && (!e.endMonth || e.endMonth >= thisMonth)).reduce((s, e) => s + e.amount, 0n),
    activeInvestors: new Set(active.map((d) => d.investorId)).size,
    overdue: group(profit.filter(isDue)), expensesDue: group(expense.filter(isDue)),
    dueNext7: group([...profit, ...expense].filter((i) => !isDue(i) && compareDates(i.dueDate, in7) <= 0)),
    settlementsPayable: sum(items.filter((i) => i.category === 'SETTLEMENT_PAYABLE')),
    refundsReceivable: sum(items.filter((i) => i.category === 'REFUND_RECEIVABLE')),
    tasfyaAwaiting: tasfya.filter((i) => i.overdue).length,
    tasfyaNext30: tasfya.filter((i) => !i.overdue && compareDates(i.dueDate, in30) <= 0).length,
  };
}

export async function tasfyaList(ctx) {
  const pf = await portfolio(ctx);
  const rows = [];
  for (const d of pf.deposits) {
    if (d.status === 'cancelled') continue;
    for (const c of d.cycles) {
      if (c.state === 'awaiting_tasfya' || c.state === 'open' || (c.state === 'closed' && c.settlement.outstanding !== 0n)) rows.push({ investorId: d.investorId, investorName: d.investor.name, depositId: d.id, depositStart: d.startDate, cycle: { ...c, installments: undefined } });
    }
  }
  return { cycles: rows, today: ctx.today };
}

// ---------------------------------------------------------------- registers and reports
const LEDGER_SQL = `SELECT l.*, o.kind AS orig_kind, i.name AS investor_name, e.name AS expense_name, u.display_name AS by_name, rv.receipt_no AS reversed_by
  FROM tasfya.ledger l LEFT JOIN tasfya.ledger o ON o.id = l.reversal_of LEFT JOIN tasfya.ledger rv ON rv.reversal_of = l.id
  LEFT JOIN tasfya.investors i ON i.id = l.investor_id LEFT JOIN tasfya.fixed_expenses e ON e.id = l.expense_id LEFT JOIN tasfya.users u ON u.id = l.created_by`;
const ledgerView = (r) => ({ ...r, reversed: r.reversed_by != null });

export async function cashRegister(ctx, { from, to } = {}) {
  let balance = 0n;
  const entries = [];
  for (const r of await ctx.q.all(`${LEDGER_SQL} ORDER BY l.business_date, l.receipt_no`)) {
    const signed = r.kind === 'REVERSAL' ? -CASH_SIGN[r.orig_kind] * r.amount : CASH_SIGN[r.kind] * r.amount;
    balance += signed;
    if ((from && r.business_date < from) || (to && r.business_date > to)) continue;
    entries.push({ ...ledgerView(r), signed, balance });
  }
  return { entries, balance };
}
export async function investorLedger(ctx, investorId) {
  return (await ctx.q.all(`${LEDGER_SQL} WHERE l.investor_id = $1 ORDER BY l.business_date, l.receipt_no`, investorId)).map(ledgerView);
}
export async function receipt(ctx, receiptNo) {
  const entry = (await ctx.q.get(`${LEDGER_SQL} WHERE l.receipt_no = $1`, BigInt(receiptNo))) ?? fail('NOT_FOUND', 404);
  const batch = await ctx.q.all(`${LEDGER_SQL} WHERE l.batch_id = $1 ORDER BY l.receipt_no`, entry.batch_id);
  return { entry: ledgerView(entry), batch: batch.map(ledgerView), reversedBy: entry.reversed_by };
}
export async function periodReport(ctx, from, to) {
  if (!isValidDate(from) || !isValidDate(to)) fail('INVALID_DATE');
  if (compareDates(from, to) > 0) fail('INVALID_RANGE');
  const sums = {};
  for (const r of await ctx.q.all(`SELECT ${SIGNED} AS kind, SUM(CASE WHEN l.kind = 'REVERSAL' THEN -l.amount ELSE l.amount END)::bigint AS s FROM tasfya.ledger l LEFT JOIN tasfya.ledger o ON o.id = l.reversal_of WHERE l.business_date BETWEEN $1 AND $2 GROUP BY 1`, from, to)) sums[r.kind] = r.s;
  const closures = (await ctx.q.all(`SELECT c.*, i.name FROM tasfya.closures c JOIN tasfya.deposits d ON d.id = c.deposit_id JOIN tasfya.investors i ON i.id = d.investor_id
    WHERE NOT EXISTS (SELECT 1 FROM tasfya.closure_reversals r WHERE r.closure_id = c.id) ORDER BY c.created_at`))
    .map((c) => ({ id: c.id, investorName: c.name, cycleNo: Number(c.cycle_no), workValue: c.work_value, settlement: c.settlement, createdAt: c.created_at, businessDate: businessDateOf(ctx, c.created_at) })) // the Cairo day, not the UTC day
    .filter((c) => compareDates(c.businessDate, from) >= 0 && compareDates(c.businessDate, to) <= 0);
  return { from, to, sums, closures };
}
