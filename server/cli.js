// Administration CLI (runs on the server only). Sensitive and destructive operations live here, not in the app:
// creating users, resetting 2FA, restoring backups, recovering keys.
//   node server/cli.js <command> [args]
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { loadConfig, loadKeys, createMasterKey, writeMasterFromRecovery } from './config.js';
import { openDb, migrate, q as makeQ, tx, SCHEMA_VERSION } from './db.js';
import { hashPassword, newTotpSecret, totpUri, encrypt, randomId } from './crypto.js';
import { appendAudit, verifyAuditChain, verifyRowsAgainstAudit, currentFingerprint, chainHead, checkAnchor } from './audit.js';
import { fileAnchor } from './anchor.js';
import { createBackup, verifyBackupFile, listBackups, restoreBackup, readState } from './backup.js';

const cfg = loadConfig();
const [cmd, ...args] = process.argv.slice(2);
const flag = (f) => args.includes(f);
const positional = args.filter((a) => !a.startsWith('--'));

async function ask(prompt, { hidden = false } = {}) {
  if (!process.stdin.isTTY) { // allow piping for automation/tests
    const data = fs.readFileSync(0, 'utf8').split(/\r?\n/);
    ask.lines ??= data; return ask.lines.shift() ?? '';
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) rl._writeToOutput = (s) => { if (s.includes(prompt)) process.stdout.write(prompt); };
  return new Promise((res) => rl.question(prompt, (a) => { rl.close(); if (hidden) process.stdout.write('\n'); res(a); }));
}
function serverRunning() {
  const lock = path.join(cfg.dataDir, 'server.lock');
  if (!fs.existsSync(lock)) return false;
  try { process.kill(Number(fs.readFileSync(lock, 'utf8')), 0); return true; } catch { return false; }
}
function open() { const keys = loadKeys(cfg); const db = openDb(cfg.dbPath); migrate(db); return { keys, db, q: makeQ(db) }; }
const now = () => new Date().toISOString();
const anchor = fileAnchor(cfg.anchorPath);
// user rows are protected by a fingerprint in the audit log (see audit.js MUTABLE); secrets themselves are never logged
const userFp = (q, keys, id) => ({ _fp: currentFingerprint(q, keys.audit, 'users', id) });
const anchorNow = (q) => anchor.write(chainHead(q));

const commands = {
  async init() {
    fs.mkdirSync(cfg.dataDir, { recursive: true });
    const code = createMasterKey(cfg);
    const { db } = open(); db.close();
    console.log('\nInstallation created.\n');
    console.log('RECOVERY CODE (write it on paper, keep two copies in two safe places, never on the phones):\n');
    console.log('   ' + code + '\n');
    console.log('Without this code the encrypted backups cannot be opened if the server is lost.');
  },
  async 'recover-keys'() {
    const code = await ask('Recovery code: ');
    const fp = writeMasterFromRecovery(cfg, code);
    console.log(`Master key restored (fingerprint ${fp}). Now run: node server/cli.js restore <backup-file>`);
  },
  async 'add-user'() {
    const [username, ...nameParts] = positional;
    if (!username || !nameParts.length) throw new Error('usage: add-user <username> <display name> [--viewer]');
    const { keys, db, q } = open();
    const pw = await ask('Password (min 10 chars): ', { hidden: true });
    const pw2 = await ask('Repeat password: ', { hidden: true });
    if (pw !== pw2) throw new Error('Passwords do not match');
    const id = randomId();
    const secret = newTotpSecret();
    tx(db, () => {
      q.run('INSERT INTO users (id, username, display_name, role, pw_hash, totp_enc, created_at) VALUES (?,?,?,?,?,?,?)', id, username, nameParts.join(' '), flag('--viewer') ? 'viewer' : 'admin', hashPassword(pw), encrypt(keys.field, Buffer.from(secret), 'totp:' + id).toString('base64'), now());
      appendAudit(q, keys.audit, { at: now(), userId: 'cli', action: 'USER_CREATE', entityType: 'users', entityId: id, after: { username, role: flag('--viewer') ? 'viewer' : 'admin', ...userFp(q, keys, id) } });
    });
    anchorNow(q);
    console.log(`\nUser "${username}" created. Add this key to an authenticator app (Google Authenticator, Microsoft Authenticator, Aegis...):\n`);
    console.log('   Key: ' + secret.match(/.{1,4}/g).join(' '));
    console.log('   URI: ' + totpUri(secret, username) + '\n');
  },
  async 'reset-totp'() {
    const [username] = positional; const { keys, db, q } = open();
    const u = q.get('SELECT id FROM users WHERE username = ?', username); if (!u) throw new Error('No such user');
    const secret = newTotpSecret();
    tx(db, () => {
      q.run('UPDATE users SET totp_enc = ?, totp_last_step = -1 WHERE id = ?', encrypt(keys.field, Buffer.from(secret), 'totp:' + u.id).toString('base64'), u.id);
      q.run('UPDATE sessions SET revoked_at = ?, revoked_by = ? WHERE user_id = ? AND revoked_at IS NULL', now(), 'cli', u.id);
      appendAudit(q, keys.audit, { at: now(), userId: 'cli', action: 'TOTP_RESET', entityType: 'users', entityId: u.id, after: userFp(q, keys, u.id) });
    });
    anchorNow(q);
    console.log('New key: ' + secret.match(/.{1,4}/g).join(' ') + '\nAll sessions of this user were revoked.');
  },
  async 'reset-password'() {
    const [username] = positional; const { keys, db, q } = open();
    const u = q.get('SELECT id FROM users WHERE username = ?', username); if (!u) throw new Error('No such user');
    const pw = await ask('New password: ', { hidden: true });
    tx(db, () => {
      q.run('UPDATE users SET pw_hash = ?, failed_count = 0, locked_until = NULL WHERE id = ?', hashPassword(pw), u.id);
      q.run('UPDATE sessions SET revoked_at = ?, revoked_by = ? WHERE user_id = ? AND revoked_at IS NULL', now(), 'cli', u.id);
      appendAudit(q, keys.audit, { at: now(), userId: 'cli', action: 'PASSWORD_RESET', entityType: 'users', entityId: u.id, after: userFp(q, keys, u.id) });
    });
    anchorNow(q);
    console.log('Password changed; sessions revoked.');
  },
  async 'set-user-status'() {
    const [username, status] = positional; const { keys, db, q } = open();
    if (!['active', 'disabled'].includes(status)) throw new Error('status must be active|disabled');
    const u = q.get('SELECT id FROM users WHERE username = ?', username); if (!u) throw new Error('No such user');
    tx(db, () => {
      q.run('UPDATE users SET status = ? WHERE id = ?', status, u.id);
      if (status === 'disabled') q.run('UPDATE sessions SET revoked_at = ?, revoked_by = ? WHERE user_id = ? AND revoked_at IS NULL', now(), 'cli', u.id);
      appendAudit(q, keys.audit, { at: now(), userId: 'cli', action: 'USER_STATUS', entityType: 'users', entityId: u.id, after: { status, ...userFp(q, keys, u.id) } });
    });
    anchorNow(q);
    console.log('Done.');
  },
  async 'revoke-sessions'() {
    const [username] = positional; const { keys, db, q } = open();
    const u = q.get('SELECT id FROM users WHERE username = ?', username); if (!u) throw new Error('No such user');
    tx(db, () => {
      const r = q.run('UPDATE sessions SET revoked_at = ?, revoked_by = ? WHERE user_id = ? AND revoked_at IS NULL', now(), 'cli', u.id);
      appendAudit(q, keys.audit, { at: now(), userId: 'cli', action: 'SESSIONS_REVOKE_ALL', entityType: 'users', entityId: u.id, reason: `${r.changes} sessions` });
      console.log(`${r.changes} sessions revoked.`);
    });
    anchorNow(q);
  },
  async integrity() {
    const { keys, q } = open();
    const chain = verifyAuditChain(q, keys.audit); const rows = verifyRowsAgainstAudit(q, keys.audit);
    const last = readState(cfg.backupDir).lastSuccess;
    const anchors = { file: checkAnchor(q, anchor.read()), lastBackup: checkAnchor(q, last?.auditSeq ? { seq: last.auditSeq, hash: last.auditHead } : null) };
    console.log(JSON.stringify({ sqlite: q.get('PRAGMA integrity_check').integrity_check, chain: { ok: chain.ok, count: chain.count, problems: chain.problems.slice(0, 20) }, anchors, rows: { ok: rows.ok, problems: rows.problems.slice(0, 20) } }, null, 2));
    if (!chain.ok || !rows.ok || !anchors.file.ok || !anchors.lastBackup.ok) process.exitCode = 2;
  },
  async backup() {
    const { keys, db } = open();
    const r = await createBackup({ db, keys, dir: cfg.backupDir, offsiteDir: cfg.offsiteDir, reason: 'manual-cli', schemaVersion: SCHEMA_VERSION });
    console.log(JSON.stringify(r, null, 2));
  },
  async 'list-backups'() {
    for (const b of listBackups(cfg.backupDir)) console.log(b.at.toISOString(), b.reason.padEnd(14), b.file);
    console.log('\nstate:', JSON.stringify(readState(cfg.backupDir)));
  },
  async 'verify-backup'() {
    const keys = loadKeys(cfg);
    const v = verifyBackupFile(path.resolve(positional[0]), keys, cfg.backupDir);
    console.log(JSON.stringify(v, null, 2)); if (!v.ok) process.exitCode = 2;
  },
  async restore() {
    if (serverRunning()) throw new Error('Stop the server first.');
    const file = path.resolve(positional[0] ?? ''); if (!fs.existsSync(file)) throw new Error('usage: restore <backup-file> [--allow-older]');
    const keys = loadKeys(cfg);
    const v = verifyBackupFile(file, keys, cfg.backupDir);
    if (!v.ok) throw new Error('Backup failed verification: ' + JSON.stringify(v));
    console.log(`Backup of ${v.header.createdAt} (${v.header.auditCount} audit rows) is valid.`);
    const ans = await ask('Type RESTORE to replace the current database: ');
    if (ans.trim() !== 'RESTORE') { console.log('Cancelled.'); return; }
    const header = await restoreBackup({ file, keys, dbPath: cfg.dbPath, dir: cfg.backupDir, allowOlder: flag('--allow-older'), schemaVersion: SCHEMA_VERSION });
    const { db, q } = open();
    tx(db, () => {
      q.run('UPDATE sessions SET revoked_at = ?, revoked_by = ? WHERE revoked_at IS NULL', now(), 'restore');
      appendAudit(q, keys.audit, { at: now(), userId: 'cli', action: 'RESTORE', entityType: 'backup', entityId: path.basename(file), reason: `restored backup created ${header.createdAt}` });
    });
    anchorNow(q); // the restored chain is the new reference
    db.close();
    if (header.movedAside) console.log('The damaged database was kept as: ' + header.movedAside);
    console.log('Restored. All sessions were revoked: both admins must log in again.');
  },
};

const fn = commands[cmd];
if (!fn) { console.log('Commands: ' + Object.keys(commands).join(', ')); process.exit(cmd ? 1 : 0); }
try { await fn(); } catch (e) { console.error('Error:', e.message); process.exit(1); }
