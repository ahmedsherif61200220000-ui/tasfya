// Encrypted, self-verifying backups. A backup is one file: magic | header length | header (JSON) | AES-256-GCM of the
// gzipped rows, with the header as authenticated data. Only the paper recovery code opens it.
// The nightly job of the private GitHub repository downloads it with a token that can do nothing else, commits it,
// and then confirms. Only a confirmed backup counts as a successful one.
import { Buffer } from 'node:buffer';
import zlib from 'node:zlib';
import { encrypt, decrypt, sha256, safeEqual } from './crypto.js';
import { verifyAuditChain, verifyRowsAgainstAudit, chainHead } from './audit.js';
import { insertRows, SCHEMA_VERSION } from './db.js';
import { fail } from './book.js';

const MAGIC = Buffer.from('TSFYBK2\n');
// Insert order respects references. Sessions, login limits and idempotency keys are deliberately not backed up.
const TABLES = [['users', 'id'], ['settings', 'key'], ['investors', 'id'], ['deposits', 'id'], ['deposit_cancellations', 'deposit_id'], ['rate_changes', 'id'], ['rate_change_cancellations', 'rate_change_id'],
  ['withdrawals', 'id'], ['withdrawal_cancellations', 'withdrawal_id'], ['closures', 'id'], ['closure_reversals', 'closure_id'], ['fixed_expenses', 'id'], ['ledger', 'receipt_no'], ['audit_log', 'seq']];
const MAX_AGE_HOURS = 36;
const STATE = { EXPORT: 'backup_export', OK: 'backup_ok' };

/** Must run in a 'read' transaction: every table is read from the same snapshot. */
export async function createBackup(q, keys, now) {
  const chain = await verifyAuditChain(q, keys.audit);
  const same = await verifyRowsAgainstAudit(q, keys.audit);
  // altered data never becomes a "good" backup: the nightly job fails and the app shows the warning
  if (!chain.ok || !same.ok) fail('INTEGRITY_FAILED', 500);
  const tables = {};
  for (const [t, order] of TABLES) tables[t] = await q.all(`SELECT * FROM tasfya.${t} ORDER BY ${order}`);
  const plain = Buffer.from(JSON.stringify(tables, (_, x) => (typeof x === 'bigint' ? x.toString() : x)));
  const header = { v: 2, createdAt: now.toISOString(), schemaVersion: SCHEMA_VERSION, sha256: sha256(plain), rows: Object.values(tables).reduce((s, r) => s + r.length, 0), auditSeq: chain.count, auditHead: chain.head, keyFingerprint: keys.fingerprint };
  const raw = JSON.stringify(header), hb = Buffer.from(raw);
  const len = Buffer.alloc(4); len.writeUInt32BE(hb.length);
  const file = Buffer.concat([MAGIC, len, hb, encrypt(keys.backup, zlib.gzipSync(plain), raw)]);
  openBackup(file, keys); // a file that cannot be opened again is never handed out
  return { file, header, fileSha256: sha256(file) };
}

/** Parse and decrypt. Throws if damaged, altered, or made by another installation. */
export function openBackup(file, keys) {
  const start = MAGIC.length + 4;
  if (file.length < start + 30 || !file.subarray(0, MAGIC.length).equals(MAGIC)) fail('BACKUP_NOT_A_BACKUP');
  const raw = file.subarray(start, start + file.readUInt32BE(MAGIC.length)).toString('utf8');
  let header; try { header = JSON.parse(raw); } catch { fail('BACKUP_DAMAGED'); }
  if (header.keyFingerprint !== keys.fingerprint) fail('BACKUP_OTHER_KEY');
  let plain; try { plain = zlib.gunzipSync(decrypt(keys.backup, file.subarray(start + Buffer.byteLength(raw)), raw)); } catch { fail('BACKUP_DAMAGED'); }
  if (sha256(plain) !== header.sha256) fail('BACKUP_DAMAGED');
  return { header, tables: JSON.parse(plain.toString('utf8')) };
}

/**
 * Load a backup into an EMPTY installation (inside one 'write' transaction). Everything is checked again after
 * loading; any difference makes the whole transaction fail. There is no way to overwrite existing records.
 */
export async function restoreBackup(ctx, file) {
  if ((await ctx.q.get('SELECT COUNT(*)::bigint AS n FROM tasfya.users')).n > 0n || (await chainHead(ctx.q)).seq > 0) fail('RESTORE_NOT_EMPTY', 409);
  const { header, tables } = openBackup(file, ctx.keys);
  if (header.schemaVersion !== SCHEMA_VERSION) fail('BACKUP_OTHER_VERSION', 409, { backup: header.schemaVersion, app: SCHEMA_VERSION });
  // The guards judge new operations one by one; a complete, already verified history is loaded without them.
  for (const t of ['ledger', 'closures']) await ctx.q.exec(`ALTER TABLE tasfya.${t} DISABLE TRIGGER USER`);
  for (const [t] of TABLES) if (tables[t]?.length) await insertRows(ctx.q, t, tables[t]);
  for (const t of ['ledger', 'closures']) await ctx.q.exec(`ALTER TABLE tasfya.${t} ENABLE TRIGGER USER`);
  const chain = await verifyAuditChain(ctx.q, ctx.keys.audit), rows = await verifyRowsAgainstAudit(ctx.q, ctx.keys.audit);
  if (!chain.ok || !rows.ok || chain.head !== header.auditHead) fail('BACKUP_FAILED_CHECKS', 409);
  ctx.w.audit({ userId: 'recovery', action: 'RESTORE', entityType: 'backup', entityId: header.sha256.slice(0, 16), reason: `backup of ${header.createdAt}` });
  return { createdAt: header.createdAt, rows: header.rows };
}

// ---------------------------------------------------------------- nightly job
export const tokenOk = (keys, token) => typeof token === 'string' && safeEqual(token, keys.backupToken);
const putState = (q, key, v) => q.run('INSERT INTO tasfya.meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, JSON.stringify(v));
const getState = async (q, key) => { const r = await q.get('SELECT value FROM tasfya.meta WHERE key = $1', key); return r ? JSON.parse(r.value) : null; };

export const noteExport = (q, b) => putState(q, STATE.EXPORT, { at: b.header.createdAt, fileSha256: b.fileSha256, size: b.file.length, auditSeq: b.header.auditSeq, auditHead: b.header.auditHead });
/** The job calls this after the file is safely stored; the checksum proves it stored exactly what was handed out. */
export async function confirmExport(q, fileSha256, now) {
  const e = await getState(q, STATE.EXPORT);
  if (!e || e.fileSha256 !== fileSha256) fail('BACKUP_UNKNOWN', 409);
  await putState(q, STATE.OK, { ...e, confirmedAt: now.toISOString() });
}
export async function backupStatus(q, now) {
  const last = await getState(q, STATE.OK);
  return { lastSuccess: last && { at: last.at, size: last.size, auditSeq: last.auditSeq, auditHead: last.auditHead }, healthy: !!last && now - new Date(last.at) < MAX_AGE_HOURS * 36e5 };
}
