// Encrypted, self-verifying backups with GFS retention (30 daily / 12 weekly / 24 monthly).
// A backup counts as "done" only after it has been decrypted, restored to a temp DB and checked.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import * as sqlite from 'node:sqlite';
const sqliteBackup = sqlite.backup;
const DatabaseSync = sqlite.Database ?? sqlite.DatabaseSync;
import { encrypt, decrypt, sha256 } from './crypto.js';
import { verifyAuditChain, verifyRowsAgainstAudit } from './audit.js';
import { q as makeQ } from './db.js';

const MAGIC = Buffer.from('TSFYBK1\n');
const PROTECTED_REASONS = new Set(['pre-restore', 'pre-migration']);

function writeAtomic(file, data) {
  const tmp = file + '.tmp-' + process.pid;
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

export function readState(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')); } catch { return { lastSuccess: null, lastFailure: null }; }
}
function writeState(dir, patch) { const s = { ...readState(dir), ...patch }; writeAtomic(path.join(dir, 'state.json'), JSON.stringify(s, null, 2)); return s; }

/** Parse and decrypt a backup file. Throws if tampered/corrupt or wrong key. */
export function openBackup(file, backupKey) {
  const buf = fs.readFileSync(file);
  if (!buf.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('BACKUP_BAD_MAGIC');
  const hlen = buf.readUInt32BE(MAGIC.length);
  const headerRaw = buf.subarray(MAGIC.length + 4, MAGIC.length + 4 + hlen).toString('utf8');
  const header = JSON.parse(headerRaw);
  let plain;
  try { plain = zlib.gunzipSync(decrypt(backupKey, buf.subarray(MAGIC.length + 4 + hlen), headerRaw)); } catch { throw new Error('BACKUP_DECRYPT_FAILED'); }
  if (sha256(plain) !== header.sha256) throw new Error('BACKUP_HASH_MISMATCH');
  return { header, plain };
}

/** Restore the plaintext DB to a temp file and run every integrity check on it. */
export function verifyBackupFile(file, keys, tmpDir) {
  const { header, plain } = openBackup(file, keys.backup);
  const tmp = path.join(tmpDir, `verify-${process.pid}-${Date.now()}.db`);
  fs.writeFileSync(tmp, plain);
  let db;
  try {
    db = new DatabaseSync(tmp, { readOnly: true });
    const q = makeQ(db);
    const integrity = q.get('PRAGMA integrity_check').integrity_check;
    const chain = verifyAuditChain(q, keys.audit);
    const rows = verifyRowsAgainstAudit(q);
    const ok = integrity === 'ok' && chain.ok && rows.ok && chain.count === header.auditCount && chain.head === header.auditHead;
    return { ok, header, integrity, chainOk: chain.ok, rowsOk: rows.ok, auditCount: chain.count };
  } finally { db?.close(); fs.rmSync(tmp, { force: true }); }
}

export async function createBackup({ db, keys, dir, offsiteDir, reason = 'scheduled', userId = 'system', schemaVersion, now = new Date() }) {
  fs.mkdirSync(dir, { recursive: true });
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const tmp = path.join(dir, `.snap-${stamp}.db`);
  try {
    await sqliteBackup(db, tmp); // consistent online snapshot (SQLite backup API)
    const plain = fs.readFileSync(tmp);
    const snap = new DatabaseSync(tmp, { readOnly: true });
    const chain = verifyAuditChain(makeQ(snap), keys.audit);
    snap.close();
    if (!chain.ok) throw new Error('LIVE_AUDIT_CHAIN_BROKEN');
    const header = { v: 1, createdAt: now.toISOString(), reason, userId, schemaVersion, sha256: sha256(plain), size: plain.length, auditCount: chain.count, auditHead: chain.head, keyFingerprint: keys.fingerprint };
    const headerRaw = JSON.stringify(header);
    const hb = Buffer.from(headerRaw);
    const len = Buffer.alloc(4); len.writeUInt32BE(hb.length);
    const file = path.join(dir, `backup-${stamp}-${reason}.tsfy`);
    writeAtomic(file, Buffer.concat([MAGIC, len, hb, encrypt(keys.backup, zlib.gzipSync(plain), headerRaw)]));
    const v = verifyBackupFile(file, keys, dir);
    if (!v.ok) throw new Error('BACKUP_VERIFY_FAILED');
    let offsite = null;
    if (offsiteDir) {
      try {
        fs.mkdirSync(offsiteDir, { recursive: true });
        const dest = path.join(offsiteDir, path.basename(file));
        fs.copyFileSync(file, dest, fs.constants.COPYFILE_EXCL);
        offsite = sha256(fs.readFileSync(dest)) === sha256(fs.readFileSync(file)) ? 'ok' : 'mismatch';
      } catch (e) { offsite = 'failed: ' + e.code; }
    }
    const result = { at: now.toISOString(), file: path.basename(file), reason, size: plain.length, auditCount: chain.count, verified: true, offsite };
    writeState(dir, { lastSuccess: result, ...(offsite && offsite !== 'ok' ? { lastOffsiteFailure: result } : {}) });
    prune(dir, now);
    return result;
  } catch (e) {
    writeState(dir, { lastFailure: { at: now.toISOString(), reason, error: e.message } });
    throw e;
  } finally { fs.rmSync(tmp, { force: true }); }
}

export function listBackups(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => /^backup-.*\.tsfy$/.test(f)).map((f) => {
    const m = /^backup-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-(.+)\.tsfy$/.exec(f);
    return m && { file: f, at: new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}Z`), reason: m[8] };
  }).filter(Boolean).sort((a, b) => b.at - a.at);
}

/** Pure retention policy: which files to keep. Newest per day (30), per ISO week (12), per month (24), last 10, protected reasons. */
export function retentionKeep(backups, now = new Date()) {
  const keep = new Set();
  const sorted = [...backups].sort((a, b) => b.at - a.at);
  sorted.slice(0, 10).forEach((b) => keep.add(b.file));
  const bucket = (fn, n) => { const seen = new Set(); for (const b of sorted) { const k = fn(b.at); if (seen.has(k)) continue; if (seen.size >= n) break; seen.add(k); keep.add(b.file); } };
  bucket((d) => d.toISOString().slice(0, 10), 30);
  bucket((d) => isoWeek(d), 12);
  bucket((d) => d.toISOString().slice(0, 7), 24);
  for (const b of sorted) if (PROTECTED_REASONS.has(b.reason) && now - b.at < 730 * 864e5) keep.add(b.file);
  return keep;
}
function isoWeek(d) {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7; t.setUTCDate(t.getUTCDate() + 4 - day);
  const y = t.getUTCFullYear();
  return `${y}-W${Math.ceil(((t - Date.UTC(y, 0, 1)) / 864e5 + 1) / 7)}`;
}
function prune(dir, now) {
  const all = listBackups(dir);
  const keep = retentionKeep(all, now);
  for (const b of all) if (!keep.has(b.file)) fs.rmSync(path.join(dir, b.file), { force: true });
}

/**
 * Restore a backup over the DB file. The server must be stopped. Refuses an older backup over a newer DB
 * unless allowOlder is set. Always snapshots the current DB first.
 */
export async function restoreBackup({ file, keys, dbPath, dir, allowOlder = false, schemaVersion }) {
  const v = verifyBackupFile(file, keys, dir);
  if (!v.ok) throw new Error('BACKUP_NOT_VALID');
  if (fs.existsSync(dbPath)) {
    const cur = new DatabaseSync(dbPath);
    const curCount = Number(cur.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n);
    if (curCount > v.header.auditCount && !allowOlder) { cur.close(); throw new Error(`BACKUP_OLDER_THAN_CURRENT (backup has ${v.header.auditCount} audit rows, current DB has ${curCount})`); }
    await createBackup({ db: cur, keys, dir, reason: 'pre-restore', schemaVersion });
    cur.close();
  }
  const { plain } = openBackup(file, keys.backup);
  for (const ext of ['-wal', '-shm']) fs.rmSync(dbPath + ext, { force: true });
  writeAtomic(dbPath, plain);
  return v.header;
}
