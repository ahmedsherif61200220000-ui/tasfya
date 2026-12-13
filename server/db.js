// SQLite (node:sqlite) on the server only. Never exposed to the network.
// Accounting tables are append-only: UPDATE/DELETE are blocked by triggers (defence in depth;
// the application never issues them). Corrections are new rows (reversals, cancellations).
import * as sqlite from 'node:sqlite';
const DatabaseSync = sqlite.Database ?? sqlite.DatabaseSync; // DatabaseSync is a deprecated alias in Node 26 (DEP0210)

const IMMUTABLE = ['deposits', 'deposit_cancellations', 'cycles', 'term_changes', 'term_change_cancellations',
  'closures', 'closure_reversals', 'ledger', 'audit_log'];

const MIGRATIONS = [
  // ---- v1 ----
  `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;

  CREATE TABLE users (
    id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, display_name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin','viewer')),
    pw_hash TEXT NOT NULL, totp_enc TEXT, totp_last_step INTEGER NOT NULL DEFAULT -1,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
    failed_count INTEGER NOT NULL DEFAULT 0, locked_until TEXT, created_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE sessions (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), token_hash TEXT NOT NULL UNIQUE, proof_hash TEXT NOT NULL,
    device_label TEXT NOT NULL, user_agent TEXT, ip TEXT,
    created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, expires_at TEXT NOT NULL,
    revoked_at TEXT, revoked_by TEXT
  ) STRICT;

  CREATE TABLE investors (
    id TEXT PRIMARY KEY, name TEXT NOT NULL CHECK (length(name) BETWEEN 2 AND 120),
    phone TEXT CHECK (phone IS NULL OR length(phone) <= 30), notes TEXT CHECK (notes IS NULL OR length(notes) <= 2000),
    archived_at TEXT, created_at TEXT NOT NULL, created_by TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1
  ) STRICT;
  CREATE INDEX investors_name ON investors(name);
  CREATE INDEX investors_phone ON investors(phone);

  CREATE TABLE deposits (
    id TEXT PRIMARY KEY, investor_id TEXT NOT NULL REFERENCES investors(id),
    principal INTEGER NOT NULL CHECK (principal > 0),
    rate_ppm INTEGER NOT NULL CHECK (rate_ppm > 0 AND rate_ppm <= 1000000),
    start_date TEXT NOT NULL, payout TEXT NOT NULL CHECK (payout IN ('monthly','annual')),
    tasfya_months INTEGER NOT NULL CHECK (tasfya_months IN (6,12)),
    note TEXT, created_at TEXT NOT NULL, created_by TEXT NOT NULL
  ) STRICT;
  CREATE INDEX deposits_investor ON deposits(investor_id);

  CREATE TABLE deposit_cancellations (
    deposit_id TEXT PRIMARY KEY REFERENCES deposits(id), reason TEXT NOT NULL CHECK (length(reason) >= 3),
    created_at TEXT NOT NULL, created_by TEXT NOT NULL
  ) STRICT;

  CREATE TABLE cycles (
    id TEXT PRIMARY KEY, deposit_id TEXT NOT NULL REFERENCES deposits(id), no INTEGER NOT NULL CHECK (no >= 1),
    start_offset INTEGER NOT NULL, start_date TEXT NOT NULL, end_date TEXT NOT NULL, months INTEGER NOT NULL,
    principal INTEGER NOT NULL CHECK (principal > 0), rate_ppm INTEGER NOT NULL CHECK (rate_ppm > 0),
    created_at TEXT NOT NULL, UNIQUE (deposit_id, no)
  ) STRICT;

  CREATE TABLE term_changes (
    id TEXT PRIMARY KEY, deposit_id TEXT NOT NULL REFERENCES deposits(id), effective_cycle_no INTEGER NOT NULL CHECK (effective_cycle_no >= 2),
    type TEXT NOT NULL CHECK (type IN ('RATE','WITHDRAW_PARTIAL','WITHDRAW_FULL')),
    rate_ppm INTEGER, amount INTEGER, reason TEXT NOT NULL, created_at TEXT NOT NULL, created_by TEXT NOT NULL,
    CHECK ((type = 'RATE' AND rate_ppm > 0 AND amount IS NULL) OR (type = 'WITHDRAW_PARTIAL' AND amount > 0 AND rate_ppm IS NULL)
           OR (type = 'WITHDRAW_FULL' AND rate_ppm IS NULL AND amount IS NULL))
  ) STRICT;

  CREATE TABLE term_change_cancellations (
    term_change_id TEXT PRIMARY KEY REFERENCES term_changes(id), reason TEXT NOT NULL, created_at TEXT NOT NULL, created_by TEXT NOT NULL
  ) STRICT;

  CREATE TABLE closures (
    id TEXT PRIMARY KEY, cycle_id TEXT NOT NULL REFERENCES cycles(id), work_value INTEGER NOT NULL CHECK (work_value >= 0),
    settlement INTEGER NOT NULL, figures_json TEXT NOT NULL, created_at TEXT NOT NULL, created_by TEXT NOT NULL
  ) STRICT;
  CREATE TABLE closure_reversals (
    closure_id TEXT PRIMARY KEY REFERENCES closures(id), reason TEXT NOT NULL CHECK (length(reason) >= 3),
    created_at TEXT NOT NULL, created_by TEXT NOT NULL
  ) STRICT;

  CREATE TABLE ledger (
    id TEXT PRIMARY KEY, receipt_no INTEGER NOT NULL UNIQUE, batch_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('CAPITAL_IN','CAPITAL_OUT','PROFIT','SETTLEMENT_PAYOUT','SETTLEMENT_REFUND','CASH_IN','CASH_OUT','REVERSAL')),
    investor_id TEXT REFERENCES investors(id), deposit_id TEXT REFERENCES deposits(id), cycle_id TEXT REFERENCES cycles(id),
    installment_no INTEGER, term_change_id TEXT REFERENCES term_changes(id),
    amount INTEGER NOT NULL CHECK (amount > 0), business_date TEXT NOT NULL, method TEXT, note TEXT,
    reversal_of TEXT UNIQUE REFERENCES ledger(id),
    created_at TEXT NOT NULL, created_by TEXT NOT NULL, session_id TEXT,
    CHECK ((kind = 'REVERSAL') = (reversal_of IS NOT NULL)),
    CHECK (kind <> 'PROFIT' OR (cycle_id IS NOT NULL AND installment_no IS NOT NULL)),
    CHECK (kind NOT IN ('SETTLEMENT_PAYOUT','SETTLEMENT_REFUND') OR cycle_id IS NOT NULL),
    CHECK (kind <> 'CAPITAL_OUT' OR term_change_id IS NOT NULL),
    CHECK (kind NOT IN ('CASH_IN','CASH_OUT') OR (note IS NOT NULL AND length(note) >= 3))
  ) STRICT;
  CREATE INDEX ledger_investor ON ledger(investor_id);
  CREATE INDEX ledger_cycle ON ledger(cycle_id, kind);
  CREATE INDEX ledger_date ON ledger(business_date);

  CREATE TABLE audit_log (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, at TEXT NOT NULL,
    user_id TEXT, session_id TEXT, device TEXT, action TEXT NOT NULL, entity_type TEXT, entity_id TEXT, investor_id TEXT,
    before_json TEXT, after_json TEXT, reason TEXT, ref_id TEXT, prev_hash TEXT NOT NULL, hash TEXT NOT NULL UNIQUE
  ) STRICT;
  CREATE INDEX audit_investor ON audit_log(investor_id);

  CREATE TABLE idempotency (
    key TEXT PRIMARY KEY, user_id TEXT NOT NULL, route TEXT NOT NULL, status INTEGER NOT NULL, response_json TEXT NOT NULL, created_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;

  -- A PROFIT payment, or the reversal of one, cannot touch a cycle that has an active Tasfya closure.
  CREATE TRIGGER ledger_closed_cycle_guard BEFORE INSERT ON ledger
  WHEN (NEW.kind = 'PROFIT' AND EXISTS (SELECT 1 FROM closures c WHERE c.cycle_id = NEW.cycle_id
          AND NOT EXISTS (SELECT 1 FROM closure_reversals r WHERE r.closure_id = c.id)))
    OR (NEW.kind = 'REVERSAL' AND EXISTS (SELECT 1 FROM ledger o JOIN closures c ON c.cycle_id = o.cycle_id
          WHERE o.id = NEW.reversal_of AND o.kind = 'PROFIT'
          AND NOT EXISTS (SELECT 1 FROM closure_reversals r WHERE r.closure_id = c.id)))
  BEGIN SELECT RAISE(ABORT, 'CYCLE_CLOSED'); END;

  -- A reversal cannot reverse a reversal.
  CREATE TRIGGER ledger_no_reverse_reversal BEFORE INSERT ON ledger
  WHEN NEW.kind = 'REVERSAL' AND (SELECT kind FROM ledger WHERE id = NEW.reversal_of) = 'REVERSAL'
  BEGIN SELECT RAISE(ABORT, 'CANNOT_REVERSE_REVERSAL'); END;

  -- Investors are never deleted (archive instead).
  CREATE TRIGGER investors_no_delete BEFORE DELETE ON investors BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;
  ` + IMMUTABLE.map((t) => `
  CREATE TRIGGER ${t}_no_update BEFORE UPDATE ON ${t} BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;
  CREATE TRIGGER ${t}_no_delete BEFORE DELETE ON ${t} BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;`).join('\n'),
];

export const SCHEMA_VERSION = MIGRATIONS.length;

export function openDb(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF;');
  return db;
}

/** Apply pending migrations, each in its own transaction. Returns [from, to]. */
export function migrate(db, { beforeMigrate } = {}) {
  const from = db.prepare('PRAGMA user_version').get().user_version;
  if (from > MIGRATIONS.length) throw new Error(`DB schema v${from} is newer than this app (v${MIGRATIONS.length}). Refusing to run.`);
  if (from < MIGRATIONS.length && from > 0 && beforeMigrate) beforeMigrate(from, MIGRATIONS.length);
  for (let v = from; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  return [from, MIGRATIONS.length];
}

/** Run fn inside BEGIN IMMEDIATE (serialises writers: the two admins cannot interleave). */
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
}

/** Prepared-statement helpers. All SQL uses bound parameters (no string building with user input). */
export function q(db) {
  const cache = new Map();
  const prep = (sql, big) => {
    const k = (big ? 'B:' : 'N:') + sql;
    let s = cache.get(k);
    if (!s) { s = db.prepare(sql); s.setReadBigInts(!!big); cache.set(k, s); }
    return s;
  };
  return {
    all: (sql, ...p) => prep(sql, true).all(...p),
    get: (sql, ...p) => prep(sql, true).get(...p),
    run: (sql, ...p) => prep(sql, false).run(...p),
  };
}
