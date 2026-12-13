// Server entry point: node server/index.js
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, loadKeys } from './config.js';
import { openDb, migrate, SCHEMA_VERSION } from './db.js';
import { createApp } from './app.js';
import { createBackup, readState, readOffsiteSync } from './backup.js';
import { fileAnchor } from './anchor.js';
import { todayIn } from '../shared/dates.js';

const cfg = loadConfig();
const keys = loadKeys(cfg);
fs.mkdirSync(cfg.backupDir, { recursive: true });

// Single-instance lock: a second server (or a restore) must not touch the same DB.
const lock = path.join(cfg.dataDir, 'server.lock');
try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx' }); } catch {
  const pid = Number(fs.readFileSync(lock, 'utf8'));
  let alive = false; try { process.kill(pid, 0); alive = true; } catch {}
  if (alive) { console.error(`Another server (pid ${pid}) is running.`); process.exit(1); }
  fs.writeFileSync(lock, String(process.pid));
}
const releaseLock = () => { try { if (fs.readFileSync(lock, 'utf8') === String(process.pid)) fs.rmSync(lock); } catch {} };
process.on('exit', releaseLock);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));

const db = openDb(cfg.dbPath);
const current = db.prepare('PRAGMA user_version').get().user_version;
if (current > 0 && current < SCHEMA_VERSION) {
  console.log(`Migrating schema v${current} -> v${SCHEMA_VERSION}: taking a verified backup first`);
  await createBackup({ db, keys, dir: cfg.backupDir, offsiteDir: cfg.offsiteDir, reason: 'pre-migration', schemaVersion: current });
}
migrate(db);

let running = null;
async function runBackup(reason, userId = 'system') {
  if (running) return running; // never two backups at once
  running = createBackup({ db, keys, dir: cfg.backupDir, offsiteDir: cfg.offsiteDir, reason, userId, schemaVersion: SCHEMA_VERSION })
    .catch((e) => { console.error('BACKUP FAILED', e.message); return { error: e.message }; })
    .finally(() => { running = null; });
  return running;
}
const backupStatus = () => {
  const s = readState(cfg.backupDir);
  const ageH = s.lastSuccess ? (Date.now() - new Date(s.lastSuccess.at)) / 36e5 : null;
  return { ...s, ageHours: ageH, healthy: ageH !== null && ageH < 26 && !(s.lastFailure && new Date(s.lastFailure.at) > new Date(s.lastSuccess.at)), offsiteConfigured: !!cfg.offsiteDir || cfg.offsiteSync, offsiteSync: cfg.offsiteSync ? readOffsiteSync(cfg.backupDir) : null };
};

let debounce = null;
const app = createApp({
  db, keys, tz: cfg.tz, secureCookies: cfg.secureCookies, trustProxy: cfg.trustProxy, anchor: fileAnchor(cfg.anchorPath), backupStatus, runBackup,
  onEvent: (ev) => { if (ev.startsWith('backup:')) { clearTimeout(debounce); debounce = setTimeout(() => runBackup(ev.slice(7)), 60_000); } },
});

// Daily backup at BACKUP_HOUR (business time zone), plus one at start-up if the last is older than 24 h.
let lastDaily = null;
setInterval(() => {
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: cfg.tz, hour: '2-digit', hour12: false }).format(new Date()));
  const day = todayIn(cfg.tz);
  if (hour === cfg.backupHourLocal && lastDaily !== day) {
    lastDaily = day; runBackup('daily');
    // stored replies of old write requests are only needed for retries: keep 30 days
    db.prepare('DELETE FROM idempotency WHERE created_at < ?').run(new Date(Date.now() - 30 * 864e5).toISOString());
  }
}, 60_000).unref();
if (!backupStatus().healthy) runBackup('startup');

http.createServer(app).listen(cfg.port, cfg.host, () => console.log(`Listening on http://${cfg.host}:${cfg.port}`));
