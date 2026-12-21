// Append-only, hash-chained audit log. Each row's hash = HMAC(auditKey, prevHash | canonical fields).
// Editing, deleting or re-ordering any row breaks the chain; without the key the chain cannot be forged.
import { hmac, randomId } from './crypto.js';
import { insertRows } from './db.js';

export const GENESIS = '0'.repeat(64);

/** Stable JSON: sorted keys, every number/bigint as a string, undefined -> null. */
export function canonical(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'bigint' || typeof v === 'number') return JSON.stringify(String(v));
  if (typeof v === 'string' || typeof v === 'boolean') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}

const FIELDS = ['id', 'at', 'user_id', 'session_id', 'device', 'action', 'entity_type', 'entity_id', 'investor_id', 'before_json', 'after_json', 'reason', 'ref_id'];
const rowHash = (key, prev, r) => hmac(key, prev + '|' + canonical(FIELDS.map((f) => r[f] ?? null)));

/**
 * Collects the new rows of one write transaction and stores them together (few round trips to the database).
 * Every inserted record gets its CREATE audit entry automatically. flush() must run before the commit; the writers'
 * lock guarantees that the chain head read here cannot move meanwhile.
 */
export class Writer {
  constructor(q, key, base) { this.q = q; this.key = key; this.base = base; this.tables = new Map(); this.events = []; this.receipt = null; }
  static async columns(q) {
    const out = new Map();
    for (const r of await q.all("SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'tasfya' ORDER BY table_name, ordinal_position")) {
      if (!out.has(r.table_name)) out.set(r.table_name, []);
      out.get(r.table_name).push(r.column_name);
    }
    return out;
  }
  async nextReceiptNo() {
    this.receipt ??= (await this.q.get('SELECT COALESCE(MAX(receipt_no), 0)::bigint AS n FROM tasfya.ledger')).n;
    return ++this.receipt;
  }
  /** Queue a record. `audited: false` for tables that are not accounting records (they log their own events). */
  insert(table, row, { investorId, audited = true } = {}) {
    const cols = this.base.columns.get(table);
    for (const k of Object.keys(row)) if (!cols.includes(k)) throw new Error(`Unknown column ${table}.${k}`);
    const full = Object.fromEntries(cols.map((c) => [c, row[c] ?? null]));
    if (!this.tables.has(table)) this.tables.set(table, []);
    this.tables.get(table).push(full);
    if (audited) this.audit({ action: 'CREATE', entityType: table, entityId: full[cols[0]], investorId, after: full });
    return full;
  }
  /** Never pass secrets here. Values are serialised canonically. */
  audit({ userId, sessionId, device, action, entityType, entityId, investorId, before, after, reason, refId }) {
    this.events.push({
      id: randomId(), at: this.base.at, user_id: userId ?? this.base.userId ?? null, session_id: sessionId ?? this.base.sessionId ?? null, device: device ?? this.base.device ?? null, action,
      entity_type: entityType ?? null, entity_id: entityId ?? null, investor_id: investorId ?? null,
      before_json: before === undefined ? null : canonical(before), after_json: after === undefined ? null : canonical(after),
      reason: reason ?? null, ref_id: refId ?? null,
    });
  }
  async flush() {
    for (const [table, rows] of this.tables) await insertRows(this.q, table, rows);
    this.tables.clear();
    if (!this.events.length) return;
    let { seq, hash } = await chainHead(this.q);
    const rows = this.events.map((r) => { const row = { seq: ++seq, ...r, prev_hash: hash }; hash = row.hash = rowHash(this.key, row.prev_hash, r); return row; });
    await insertRows(this.q, 'audit_log', rows);
    this.events = [];
  }
}

/** Verify the whole chain. Returns { ok, count, head, problems[] }. */
export async function verifyAuditChain(q, key) {
  const problems = [];
  let prev = GENESIS, count = 0;
  for (const r of await q.all('SELECT * FROM tasfya.audit_log ORDER BY seq')) {
    const seq = Number(r.seq);
    if (seq !== count + 1) problems.push({ seq, problem: 'SEQUENCE_GAP' });
    if (r.prev_hash !== prev) problems.push({ seq, problem: 'BROKEN_LINK' });
    if (rowHash(key, r.prev_hash, r) !== r.hash) problems.push({ seq, problem: 'HASH_MISMATCH' });
    prev = r.hash; count = seq;
  }
  return { ok: problems.length === 0, count, head: prev, problems };
}

/**
 * The chain alone cannot reveal that its newest rows were cut off. The head (seq + hash) is therefore also kept
 * outside the database: inside every backup (stored at GitHub) and on the admins' phones, which present the last
 * head they saw. The anchored row must still exist with the same hash.
 */
export async function chainHead(q) {
  const r = await q.get('SELECT seq, hash FROM tasfya.audit_log ORDER BY seq DESC LIMIT 1');
  return r ? { seq: Number(r.seq), hash: r.hash } : { seq: 0, hash: GENESIS };
}
export async function checkAnchor(q, anchor) {
  if (!anchor || !anchor.seq) return { ok: true, checked: false };
  const r = await q.get('SELECT hash FROM tasfya.audit_log WHERE seq = $1', anchor.seq);
  if (!r) return { ok: false, checked: true, problem: 'ANCHORED_ROWS_MISSING' };
  if (r.hash !== anchor.hash) return { ok: false, checked: true, problem: 'ANCHOR_HASH_MISMATCH' };
  return { ok: true, checked: true };
}

/**
 * Cross-check: every row of every append-only table must equal the snapshot recorded in its CREATE audit entry.
 * Detects rows edited or inserted behind the application's back (e.g. with triggers dropped).
 */
export const AUDITED_TABLES = ['deposits', 'deposit_cancellations', 'rate_changes', 'rate_change_cancellations', 'withdrawals', 'withdrawal_cancellations', 'closures', 'closure_reversals', 'ledger'];
const PK = { deposit_cancellations: 'deposit_id', rate_change_cancellations: 'rate_change_id', withdrawal_cancellations: 'withdrawal_id', closure_reversals: 'closure_id' };

/**
 * Mutable tables: every change records, in its audit entry, a keyed fingerprint (`_fp`) of the protected columns
 * after the change. Secrets (password hash, encrypted TOTP) are covered by the fingerprint but never written into
 * the log. The latest fingerprint must match the row as it is now. The last TOTP step is deliberately not protected.
 */
export const MUTABLE = {
  investors: { pk: 'id', cols: ['id', 'name', 'phone', 'notes', 'archived_at', 'created_at', 'created_by', 'version'] },
  fixed_expenses: { pk: 'id', cols: ['id', 'name', 'notes', 'amount', 'start_month', 'end_month', 'created_at', 'created_by', 'version'] },
  users: { pk: 'id', cols: ['id', 'username', 'display_name', 'role', 'pw_hash', 'totp_enc', 'status', 'created_at'] },
  settings: { pk: 'key', cols: ['key', 'value'] },
};
export function rowFingerprint(key, table, row) {
  return hmac(key, `row:${table}|` + canonical(MUTABLE[table].cols.map((c) => row[c] ?? null)));
}

export async function verifyRowsAgainstAudit(q, key) {
  const problems = [];
  const entries = await q.all("SELECT action, entity_type, entity_id, after_json FROM tasfya.audit_log WHERE after_json IS NOT NULL AND (action = 'CREATE' OR after_json LIKE '%\"_fp\":%') ORDER BY seq");
  for (const [t, { pk }] of Object.entries(MUTABLE)) {
    const latest = new Map();
    for (const a of entries) if (a.entity_type === t && a.action !== 'CREATE') { try { latest.set(a.entity_id, JSON.parse(a.after_json)._fp); } catch { /* malformed entry: the chain check reports tampering */ } }
    for (const r of await q.all(`SELECT * FROM tasfya.${t}`)) { // t comes from the constant above, never from input
      const fp = latest.get(r[pk]);
      if (!fp) problems.push({ table: t, id: r[pk], problem: 'NO_AUDIT_ENTRY' });
      else if (fp !== rowFingerprint(key, t, r)) problems.push({ table: t, id: r[pk], problem: 'ROW_DIFFERS_FROM_AUDIT' });
      latest.delete(r[pk]);
    }
    for (const id of latest.keys()) problems.push({ table: t, id, problem: 'ROW_MISSING' });
  }
  for (const t of AUDITED_TABLES) {
    const pk = PK[t] ?? 'id';
    const snaps = new Map();
    for (const a of entries) if (a.entity_type === t && a.action === 'CREATE') snaps.set(a.entity_id, a.after_json);
    for (const r of await q.all(`SELECT * FROM tasfya.${t}`)) {
      const snap = snaps.get(r[pk]);
      if (!snap) problems.push({ table: t, id: r[pk], problem: 'NO_AUDIT_ENTRY' });
      else if (snap !== canonical({ ...r })) problems.push({ table: t, id: r[pk], problem: 'ROW_DIFFERS_FROM_AUDIT' });
      snaps.delete(r[pk]);
    }
    for (const id of snaps.keys()) problems.push({ table: t, id, problem: 'ROW_MISSING' });
  }
  return { ok: problems.length === 0, problems };
}
