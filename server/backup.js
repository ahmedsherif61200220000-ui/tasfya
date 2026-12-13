// Encrypted, self-verifying backups with GFS retention (30 daily / 12 weekly / 24 monthly).
// A backup counts as "done" only after it has been decrypted, restored to a temp DB and checked.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import * as sqlite from 'node:sqlite';
const sqliteBackup = sqlite.backup;
const DatabaseSync = sqlite.Database ?? sqlite.DatabaseSync;
import { encrypt, decrypt, sha256 } from './crypto.js';
import { verifyAuditChain, verifyRowsAgainstAudit, chainHead } from './audit.js';
import { q as makeQ } from './db.js';

const MAGIC = Buffer.from('TSFYBK1\n');
const PROTECTED_REASONS = new Set(['pre-restore', 'pre-migration']);

function writeAtomic(file, data) {
  const tmp = file + '.tmp-' + process.pid;
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

/** Remove a SQLite file together with the -wal / -shm files SQLite may have created next to it. */
function rmDb(file) { for (const ext of ['', '-wal', '-shm', '-journal']) fs.rmSync(file + ext, { force: true }); }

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
    const rows = verifyRowsAgainstAudit(q, keys.audit);
    const version = Number(q.get('PRAGMA user_version').user_version);
    const ok = integrity === 'ok' && chain.ok && rows.ok && chain.count === header.auditCount && chain.head === header.auditHead;
    return { ok, header, integrity, chainOk: chain.ok, rowsOk: rows.ok, auditCount: chain.count, schemaVersion: version };
  } finally { db?.close(); rmDb(tmp); }
}

export async function createBackup({ db, keys, dir, offsiteDir, reason = 'scheduled', userId = 'system', schemaVersion, now = new Date() }) {
  fs.mkdirSync(dir, { recursive: true });
  // never reuse an existing file name (two backups in the same millisecond would overwrite a good copy)
  let t = +now, stamp;
  do { stamp = new Date(t++).toISOString().replace(/[:.]/g, '-'); } while (fs.existsSync(path.join(dir, `backup-${stamp}-${reason}.tsfy`)));
  const tmp = path.join(dir, `.snap-${stamp}.db`);
  try {
    await sqliteBackup(db, tmp); // consistent online snapshot (SQLite backup API)
    const plain = fs.readFileSync(tmp);
    const snap = new DatabaseSync(tmp, { readOnly: true });
    const chain = verifyAuditChain(makeQ(snap), keys.audit);
    const head = chainHead(makeQ(snap));
    snap.close();
    if (!chain.ok) throw new Error('LIVE_AUDIT_CHAIN_BROKEN');
    const header = { v: 1, createdAt: now.toISOString(), reason, userId, schemaVersion, sha256: sha256(plain), size: plain.length, auditCount: chain.count, auditHead: chain.head, auditSeq: head.seq, keyFingerprint: keys.fingerprint };
    const headerRaw = JSON.stringify(header);
    const hb = Buffer.from(headerRaw);
    const len = Buffer.alloc(4); len.writeUInt32BE(hb.length);
    const file = path.join(dir, `backup-${stamp}-${reason}.tsfy`);
    writeAtomic(file, Buffer.concat([MAGIC, len, hb, encrypt(keys.backup, zlib.gzipSync(plain), headerRaw)]));
    let v; try { v = verifyBackupFile(file, keys, dir); } catch { v = { ok: false }; }
    if (!v.ok) { fs.rmSync(file, { force: true }); throw new Error('BACKUP_VERIFY_FAILED'); } // a file that failed verification is never kept
    let offsite = null;
    if (offsiteDir) {
      try {
        fs.mkdirSync(offsiteDir, { recursive: true });
        const dest = path.join(offsiteDir, path.basename(file));
        fs.copyFileSync(file, dest, fs.constants.COPYFILE_EXCL);
        offsite = sha256(fs.readFileSync(dest)) === sha256(fs.readFileSync(file)) ? 'ok' : 'mismatch';
      } catch (e) { offsite = 'failed: ' + e.code; }
    }
    const result = { at: now.toISOString(), file: path.basename(file), reason, size: plain.length, auditCount: chain.count, auditSeq: head.seq, auditHead: chain.head, verified: true, offsite };
    writeState(dir, { lastSuccess: result, ...(offsite && offsite !== 'ok' ? { lastOffsiteFailure: result } : {}) });
    prune(dir, now);
    return result;
  } catch (e) {
    writeState(dir, { lastFailure: { at: now.toISOString(), reason, error: e.message } });
    throw e;
  } finally { rmDb(tmp); }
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
  // a backup made by a newer version of the app would leave a database this version refuses to open
  if (schemaVersion != null && (v.schemaVersion > schemaVersion || Number(v.header.schemaVersion ?? 0) > schemaVersion)) {
    throw new Error(`BACKUP_FROM_NEWER_VERSION (backup schema ${v.schemaVersion}, this app ${schemaVersion})`);
  }
  let movedAside = null;
  if (fs.existsSync(dbPath)) {
    let cur = null, curCount = null;
    try {
      cur = new DatabaseSync(dbPath);
      if (cur.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('corrupt');
      curCount = Number(cur.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n);
    } catch { cur?.close(); cur = null; }
    if (cur) {
      if (curCount > v.header.auditCount && !allowOlder) { cur.close(); throw new Error(`BACKUP_OLDER_THAN_CURRENT (backup has ${v.header.auditCount} audit rows, current DB has ${curCount})`); }
      try { await createBackup({ db: cur, keys, dir, reason: 'pre-restore', schemaVersion }); } finally { cur.close(); }
    } else {
      // The current database cannot be read (the main disaster case). It cannot be backed up, so it is kept
      // as a file next to the database instead; this needs the same explicit confirmation as an older restore.
      if (!allowOlder) throw new Error('CURRENT_DB_UNREADABLE (use --allow-older to restore; the damaged file is kept aside)');
      movedAside = `${dbPath}.damaged-${Date.now()}`;
      for (const ext of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + ext)) fs.renameSync(dbPath + ext, movedAside + ext);
    }
  }
  const { plain } = openBackup(file, keys.backup);
  for (const ext of ['-wal', '-shm']) fs.rmSync(dbPath + ext, { force: true });
  writeAtomic(dbPath, plain);
  return { ...v.header, movedAside };
}

/** State written by the separate off-site upload job (deploy/offsite-sync.sh). Older than 26 h = not OK. */
export function readOffsiteSync(dir, now = new Date()) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(dir, 'offsite-state.json'), 'utf8'));
    const at = new Date(s.at); if (Number.isNaN(at.getTime())) throw new Error();
    const stale = (now - at) / 36e5 >= 26;
    return { ok: s.ok === true && !stale, at: at.toISOString(), error: s.ok !== true ? String(s.error ?? 'FAILED').slice(0, 80) : stale ? 'STALE' : null };
  } catch { return { ok: false, at: null, error: 'NEVER_RAN' }; }
}
