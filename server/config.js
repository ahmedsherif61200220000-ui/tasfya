// Configuration from environment variables. Secrets never live in the source code or in the app bundle.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { deriveKeys, masterToRecoveryCode, recoveryCodeToMaster } from './crypto.js';

export function loadConfig(env = process.env) {
  const dataDir = path.resolve(env.DATA_DIR ?? 'data');
  return {
    dataDir,
    dbPath: path.join(dataDir, 'app.db'),
    keyFile: env.MASTER_KEY_FILE ? path.resolve(env.MASTER_KEY_FILE) : path.join(dataDir, 'master.key'),
    backupDir: path.resolve(env.BACKUP_DIR ?? path.join(dataDir, 'backups')),
    offsiteDir: env.OFFSITE_BACKUP_DIR ? path.resolve(env.OFFSITE_BACKUP_DIR) : null,
    offsiteSync: env.OFFSITE_SYNC === '1', // a separate job (deploy/offsite-sync.sh) uploads the backups and writes offsite-state.json
    host: env.HOST ?? '127.0.0.1', // behind a TLS reverse proxy / tunnel; never 0.0.0.0 without TLS in front
    port: Number(env.PORT ?? 8080),
    secureCookies: env.SECURE_COOKIES === '1',
    trustProxy: env.TRUST_PROXY === '1', // only behind a reverse proxy that sets X-Forwarded-For (Caddy)
    anchorPath: path.join(dataDir, 'audit-anchor.json'),
    tz: env.TZ_BUSINESS ?? 'Africa/Cairo',
    backupHourLocal: Number(env.BACKUP_HOUR ?? 3),
  };
}

export function loadKeys(cfg) {
  if (!fs.existsSync(cfg.keyFile)) throw new Error(`Master key not found at ${cfg.keyFile}. Run "node server/cli.js init" (new install) or "recover-keys" (disaster recovery).`);
  const master = Buffer.from(fs.readFileSync(cfg.keyFile, 'utf8').trim(), 'base64');
  if (master.length !== 32) throw new Error('Master key file is invalid');
  return deriveKeys(master);
}

/** Create a new master key. Returns the recovery code, which must be written on paper and kept off the phones. */
export function createMasterKey(cfg) {
  if (fs.existsSync(cfg.keyFile)) throw new Error('Master key already exists: refusing to overwrite');
  fs.mkdirSync(path.dirname(cfg.keyFile), { recursive: true });
  const master = crypto.randomBytes(32);
  fs.writeFileSync(cfg.keyFile, master.toString('base64'), { mode: 0o600, flag: 'wx' });
  return masterToRecoveryCode(master);
}

export function writeMasterFromRecovery(cfg, code) {
  if (fs.existsSync(cfg.keyFile)) throw new Error('Master key already exists: refusing to overwrite');
  const master = recoveryCodeToMaster(code);
  fs.mkdirSync(path.dirname(cfg.keyFile), { recursive: true });
  fs.writeFileSync(cfg.keyFile, master.toString('base64'), { mode: 0o600, flag: 'wx' });
  return deriveKeys(master).fingerprint;
}
