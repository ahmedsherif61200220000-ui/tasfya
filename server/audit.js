// Append-only, hash-chained audit log. Each row's hash = HMAC(auditKey, prevHash | canonical fields).
// Editing, deleting or re-ordering any row breaks the chain; without the key the chain cannot be forged.
import { hmac, randomId } from './crypto.js';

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

/** Never pass secrets here. Values are serialised canonically. */
export function appendAudit(q, key, { at, userId, sessionId, device, action, entityType, entityId, investorId, before, after, reason, refId }) {
  const last = q.get('SELECT hash FROM audit_log ORDER BY seq DESC LIMIT 1');
  const prev = last ? last.hash : GENESIS;
  const r = {
    id: randomId(), at, user_id: userId ?? null, session_id: sessionId ?? null, device: device ?? null, action,
    entity_type: entityType ?? null, entity_id: entityId ?? null, investor_id: investorId ?? null,
    before_json: before === undefined ? null : canonical(before), after_json: after === undefined ? null : canonical(after),
    reason: reason ?? null, ref_id: refId ?? null,
  };
  const hash = rowHash(key, prev, r);
  q.run(`INSERT INTO audit_log (id, at, user_id, session_id, device, action, entity_type, entity_id, investor_id, before_json, after_json, reason, ref_id, prev_hash, hash)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  r.id, r.at, r.user_id, r.session_id, r.device, r.action, r.entity_type, r.entity_id, r.investor_id, r.before_json, r.after_json, r.reason, r.ref_id, prev, hash);
  return { id: r.id, hash };
}

/** Verify the whole chain. Returns { ok, count, head, problems[] }. */
export function verifyAuditChain(q, key) {
  const problems = [];
  let prev = GENESIS, count = 0, expectedSeq = null;
  for (const r of q.all('SELECT * FROM audit_log ORDER BY seq')) {
    const seq = Number(r.seq);
    if (expectedSeq !== null && seq !== expectedSeq) problems.push({ seq, problem: 'SEQUENCE_GAP' });
    expectedSeq = seq + 1;
    if (r.prev_hash !== prev) problems.push({ seq, problem: 'BROKEN_LINK' });
    if (rowHash(key, r.prev_hash, r) !== r.hash) problems.push({ seq, problem: 'HASH_MISMATCH' });
    prev = r.hash; count++;
  }
  return { ok: problems.length === 0, count, head: prev, problems };
}

/**
 * The chain alone cannot reveal that its newest rows were cut off. The head (seq + hash) is therefore also kept
 * outside the database (anchor file next to it, and inside every backup header). The anchored row must still
 * exist with the same hash.
 */
export function chainHead(q) {
  const r = q.get('SELECT seq, hash FROM audit_log ORDER BY seq DESC LIMIT 1');
  return r ? { seq: Number(r.seq), hash: r.hash } : { seq: 0, hash: GENESIS };
}
export function checkAnchor(q, anchor) {
  if (!anchor || !anchor.seq) return { ok: true, checked: false };
  const r = q.get('SELECT hash FROM audit_log WHERE seq = ?', anchor.seq);
  if (!r) return { ok: false, checked: true, problem: 'ANCHORED_ROWS_MISSING', anchor };
  if (r.hash !== anchor.hash) return { ok: false, checked: true, problem: 'ANCHOR_HASH_MISMATCH', anchor };
  return { ok: true, checked: true };
}

/**
 * Cross-check: every row of every append-only table must equal the snapshot recorded in its CREATE audit entry.
 * Detects rows edited or inserted behind the application's back (e.g. with triggers dropped).
 */
export const AUDITED_TABLES = ['deposits', 'deposit_cancellations', 'cycles', 'term_changes', 'term_change_cancellations', 'closures', 'closure_reversals', 'ledger'];
const PK = { deposit_cancellations: 'deposit_id', term_change_cancellations: 'term_change_id', closure_reversals: 'closure_id' };

/**
 * Mutable tables (investors, users, settings): every change records, in its audit entry, a keyed fingerprint
 * (`_fp`) of the protected columns after the change. Secrets (password hash, encrypted TOTP) are covered by the
 * fingerprint but never written into the log. The latest fingerprint must match the row as it is now.
 * Volatile columns (login counters, last TOTP step) are deliberately not protected.
 */
export const MUTABLE = {
  investors: { pk: 'id', cols: ['id', 'name', 'phone', 'notes', 'archived_at', 'created_at', 'created_by', 'version'] },
  users: { pk: 'id', cols: ['id', 'username', 'display_name', 'role', 'pw_hash', 'totp_enc', 'status', 'created_at'] },
  settings: { pk: 'key', cols: ['key', 'value'] },
};
export function rowFingerprint(key, table, row) {
  return hmac(key, `row:${table}|` + canonical(MUTABLE[table].cols.map((c) => row[c] ?? null)));
}
/** Fingerprint of the row as it is now in the database (call right after the change, inside the transaction). */
export function currentFingerprint(q, key, table, id) {
  const { pk } = MUTABLE[table];
  const row = q.get(`SELECT * FROM ${table} WHERE ${pk} = ?`, id); // table/pk from the constant above
  return row ? rowFingerprint(key, table, row) : null;
}

export function verifyRowsAgainstAudit(q, key) {
  const problems = [];
  if (key) {
    for (const [t, { pk }] of Object.entries(MUTABLE)) {
      const latest = new Map();
      for (const a of q.all("SELECT entity_id, after_json FROM audit_log WHERE entity_type = ? AND after_json LIKE '%\"_fp\":%' ORDER BY seq", t)) {
        try { latest.set(a.entity_id, JSON.parse(a.after_json)._fp); } catch { /* malformed entry: the chain check reports tampering */ }
      }
      for (const r of q.all(`SELECT * FROM ${t}`)) {
        const fp = latest.get(r[pk]);
        if (!fp) problems.push({ table: t, id: r[pk], problem: 'NO_AUDIT_ENTRY' });
        else if (fp !== rowFingerprint(key, t, r)) problems.push({ table: t, id: r[pk], problem: 'ROW_DIFFERS_FROM_AUDIT' });
      }
    }
  }
  for (const t of AUDITED_TABLES) {
    const pk = PK[t] ?? 'id';
    const snaps = new Map();
    for (const a of q.all("SELECT entity_id, after_json FROM audit_log WHERE action = 'CREATE' AND entity_type = ?", t)) snaps.set(a.entity_id, a.after_json);
    const rows = q.all(`SELECT * FROM ${t}`); // t comes from the constant list above, never from input
    for (const r of rows) {
      const snap = snaps.get(r[pk]);
      if (!snap) problems.push({ table: t, id: r[pk], problem: 'NO_AUDIT_ENTRY' });
      else if (snap !== canonical({ ...r })) problems.push({ table: t, id: r[pk], problem: 'ROW_DIFFERS_FROM_AUDIT' });
      snaps.delete(r[pk]);
    }
    for (const id of snaps.keys()) problems.push({ table: t, id, problem: 'ROW_MISSING' });
  }
  return { ok: problems.length === 0, problems };
}
