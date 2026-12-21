// Postgres schema and the small database interface used by the rest of the server.
// Everything lives in the schema "tasfya", which is NOT exposed by Supabase's Data API; as a second barrier every
// table has row-level security enabled with no policy, and the public roles have no rights at all.
// Accounting tables are append-only: UPDATE/DELETE/TRUNCATE are blocked by triggers. Corrections are new rows.
//
// A driver offers: tx(mode, fn) -> runs fn(q) in one transaction ('write' = serialised writers, 'read' = one
// consistent snapshot), where q has all/get/run/exec. int8 columns arrive as BigInt.

const IMMUTABLE = ['deposits', 'deposit_cancellations', 'rate_changes', 'rate_change_cancellations', 'withdrawals', 'withdrawal_cancellations',
  'closures', 'closure_reversals', 'ledger', 'audit_log'];
const ALL_TABLES = ['meta', 'users', 'sessions', 'login_failures', 'investors', 'fixed_expenses', 'idempotency', 'settings', ...IMMUTABLE];

const MIGRATIONS = [
  // ---- v1 ----
  `
  CREATE TABLE tasfya.users (
    id text PRIMARY KEY, username text NOT NULL UNIQUE CHECK (username = lower(username)), display_name text NOT NULL,
    role text NOT NULL CHECK (role IN ('admin','viewer')),
    pw_hash text NOT NULL, totp_enc text NOT NULL, totp_last_step bigint NOT NULL DEFAULT -1,
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')), created_at text NOT NULL
  );
  CREATE TABLE tasfya.sessions (
    id text PRIMARY KEY, user_id text NOT NULL REFERENCES tasfya.users(id), token_hash text NOT NULL UNIQUE,
    device_label text NOT NULL, user_agent text, ip text,
    created_at text NOT NULL, last_seen_at text NOT NULL, expires_at text NOT NULL, revoked_at text, revoked_by text
  );
  -- failed logins; keys are HMACs, so neither user names nor addresses are readable here
  CREATE TABLE tasfya.login_failures (key text NOT NULL, at text NOT NULL);
  CREATE INDEX login_failures_key ON tasfya.login_failures(key, at);

  -- name, phone and notes arrive already encrypted by the phones ("e1." + base64url); the server cannot read them
  CREATE TABLE tasfya.investors (
    id text PRIMARY KEY, name text NOT NULL CHECK (name LIKE 'e1.%'), phone text CHECK (phone LIKE 'e1.%'), notes text CHECK (notes LIKE 'e1.%'),
    archived_at text, created_at text NOT NULL, created_by text NOT NULL, version bigint NOT NULL DEFAULT 1
  );
  CREATE TABLE tasfya.deposits (
    id text PRIMARY KEY, investor_id text NOT NULL REFERENCES tasfya.investors(id),
    principal bigint NOT NULL CHECK (principal > 0), rate_ppm bigint NOT NULL CHECK (rate_ppm > 0 AND rate_ppm <= 1000000),
    start_date text NOT NULL, payout text NOT NULL CHECK (payout IN ('monthly','annual')),
    tasfya_months bigint NOT NULL CHECK (tasfya_months IN (6,12)), note text, created_at text NOT NULL, created_by text NOT NULL
  );
  CREATE INDEX deposits_investor ON tasfya.deposits(investor_id);
  CREATE TABLE tasfya.deposit_cancellations (
    deposit_id text PRIMARY KEY REFERENCES tasfya.deposits(id), reason text NOT NULL, created_at text NOT NULL, created_by text NOT NULL
  );
  CREATE TABLE tasfya.rate_changes (
    id text PRIMARY KEY, deposit_id text NOT NULL REFERENCES tasfya.deposits(id), effective_cycle_no bigint NOT NULL CHECK (effective_cycle_no >= 2),
    rate_ppm bigint NOT NULL CHECK (rate_ppm > 0 AND rate_ppm <= 1000000), reason text NOT NULL, created_at text NOT NULL, created_by text NOT NULL
  );
  CREATE INDEX rate_changes_deposit ON tasfya.rate_changes(deposit_id);
  CREATE TABLE tasfya.rate_change_cancellations (
    rate_change_id text PRIMARY KEY REFERENCES tasfya.rate_changes(id), reason text NOT NULL, created_at text NOT NULL, created_by text NOT NULL
  );
  CREATE TABLE tasfya.withdrawals (
    id text PRIMARY KEY, deposit_id text NOT NULL REFERENCES tasfya.deposits(id), type text NOT NULL CHECK (type IN ('PARTIAL','FULL')),
    amount bigint NOT NULL CHECK (amount > 0), business_date text NOT NULL, reason text NOT NULL, created_at text NOT NULL, created_by text NOT NULL
  );
  CREATE INDEX withdrawals_deposit ON tasfya.withdrawals(deposit_id);
  CREATE TABLE tasfya.withdrawal_cancellations (
    withdrawal_id text PRIMARY KEY REFERENCES tasfya.withdrawals(id), reason text NOT NULL, created_at text NOT NULL, created_by text NOT NULL
  );
  CREATE TABLE tasfya.closures (
    id text PRIMARY KEY, deposit_id text NOT NULL REFERENCES tasfya.deposits(id), cycle_no bigint NOT NULL CHECK (cycle_no >= 1),
    work_value bigint NOT NULL CHECK (work_value >= 0), settlement bigint NOT NULL, figures_json text NOT NULL, created_at text NOT NULL, created_by text NOT NULL
  );
  CREATE INDEX closures_deposit ON tasfya.closures(deposit_id, cycle_no);
  CREATE TABLE tasfya.closure_reversals (
    closure_id text PRIMARY KEY REFERENCES tasfya.closures(id), reason text NOT NULL, created_at text NOT NULL, created_by text NOT NULL
  );
  -- charity and other fixed monthly amounts; the name is encrypted like the investors'
  CREATE TABLE tasfya.fixed_expenses (
    id text PRIMARY KEY, name text NOT NULL CHECK (name LIKE 'e1.%'), notes text CHECK (notes LIKE 'e1.%'), amount bigint NOT NULL CHECK (amount > 0),
    start_month text NOT NULL, end_month text, created_at text NOT NULL, created_by text NOT NULL, version bigint NOT NULL DEFAULT 1
  );
  CREATE TABLE tasfya.ledger (
    id text PRIMARY KEY, receipt_no bigint NOT NULL UNIQUE, batch_id text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('CAPITAL_IN','CAPITAL_OUT','PROFIT','SETTLEMENT_PAYOUT','SETTLEMENT_REFUND','EXPENSE','CASH_IN','CASH_OUT','REVERSAL')),
    investor_id text REFERENCES tasfya.investors(id), deposit_id text REFERENCES tasfya.deposits(id), cycle_no bigint, installment_no bigint,
    period text, withdrawal_id text REFERENCES tasfya.withdrawals(id), expense_id text REFERENCES tasfya.fixed_expenses(id),
    amount bigint NOT NULL CHECK (amount > 0), business_date text NOT NULL, method text, note text,
    reversal_of text UNIQUE REFERENCES tasfya.ledger(id), created_at text NOT NULL, created_by text NOT NULL, session_id text,
    CHECK ((kind = 'REVERSAL') = (reversal_of IS NOT NULL)),
    CHECK (kind <> 'PROFIT' OR (deposit_id IS NOT NULL AND cycle_no IS NOT NULL AND installment_no IS NOT NULL)),
    CHECK (kind NOT IN ('SETTLEMENT_PAYOUT','SETTLEMENT_REFUND') OR (deposit_id IS NOT NULL AND cycle_no IS NOT NULL)),
    CHECK (kind <> 'CAPITAL_OUT' OR withdrawal_id IS NOT NULL),
    CHECK (kind <> 'EXPENSE' OR (expense_id IS NOT NULL AND period IS NOT NULL)),
    CHECK (kind NOT IN ('CASH_IN','CASH_OUT') OR note IS NOT NULL)
  );
  CREATE INDEX ledger_investor ON tasfya.ledger(investor_id);
  CREATE INDEX ledger_deposit ON tasfya.ledger(deposit_id, cycle_no, kind);
  CREATE INDEX ledger_date ON tasfya.ledger(business_date, receipt_no);

  CREATE TABLE tasfya.audit_log (
    seq bigint PRIMARY KEY, id text NOT NULL UNIQUE, at text NOT NULL,
    user_id text, session_id text, device text, action text NOT NULL, entity_type text, entity_id text, investor_id text,
    before_json text, after_json text, reason text, ref_id text, prev_hash text NOT NULL, hash text NOT NULL UNIQUE
  );
  CREATE INDEX audit_investor ON tasfya.audit_log(investor_id, seq);
  CREATE TABLE tasfya.idempotency (key text PRIMARY KEY, user_id text NOT NULL, route text NOT NULL, response_json text NOT NULL, created_at text NOT NULL);
  CREATE TABLE tasfya.settings (key text PRIMARY KEY, value text NOT NULL);

  CREATE FUNCTION tasfya.append_only() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $f$ BEGIN RAISE EXCEPTION 'APPEND_ONLY'; END $f$;

  -- A PROFIT payment, or the reversal of one, cannot touch a cycle that has an active Tasfya. No double reversal of a
  -- settlement either way, and a reversal cannot reverse a reversal.
  CREATE FUNCTION tasfya.ledger_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $f$
  DECLARE o tasfya.ledger%ROWTYPE;
  BEGIN
    o := NEW;
    IF NEW.kind = 'REVERSAL' THEN
      SELECT * INTO o FROM tasfya.ledger WHERE id = NEW.reversal_of;
      IF o.kind = 'REVERSAL' THEN RAISE EXCEPTION 'CANNOT_REVERSE_REVERSAL'; END IF;
      IF o.amount IS DISTINCT FROM NEW.amount THEN RAISE EXCEPTION 'REVERSAL_AMOUNT'; END IF;
    END IF;
    IF o.kind = 'PROFIT' AND EXISTS (SELECT 1 FROM tasfya.closures c WHERE c.deposit_id = o.deposit_id AND c.cycle_no = o.cycle_no
        AND NOT EXISTS (SELECT 1 FROM tasfya.closure_reversals r WHERE r.closure_id = c.id)) THEN RAISE EXCEPTION 'CYCLE_CLOSED'; END IF;
    IF NEW.kind = 'EXPENSE' AND EXISTS (SELECT 1 FROM tasfya.ledger l WHERE l.kind = 'EXPENSE' AND l.expense_id = NEW.expense_id AND l.period = NEW.period
        AND NOT EXISTS (SELECT 1 FROM tasfya.ledger r WHERE r.reversal_of = l.id)) THEN RAISE EXCEPTION 'ALREADY_PAID'; END IF;
    RETURN NEW;
  END $f$;
  CREATE TRIGGER ledger_guard BEFORE INSERT ON tasfya.ledger FOR EACH ROW EXECUTE FUNCTION tasfya.ledger_guard();

  -- one active Tasfya per cycle
  CREATE FUNCTION tasfya.closure_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $f$
  BEGIN
    IF EXISTS (SELECT 1 FROM tasfya.closures c WHERE c.deposit_id = NEW.deposit_id AND c.cycle_no = NEW.cycle_no
        AND NOT EXISTS (SELECT 1 FROM tasfya.closure_reversals r WHERE r.closure_id = c.id)) THEN RAISE EXCEPTION 'ALREADY_CLOSED'; END IF;
    RETURN NEW;
  END $f$;
  CREATE TRIGGER closure_guard BEFORE INSERT ON tasfya.closures FOR EACH ROW EXECUTE FUNCTION tasfya.closure_guard();

  -- investors and fixed expenses are never deleted (archive / stop instead)
  CREATE TRIGGER investors_no_delete BEFORE DELETE ON tasfya.investors FOR EACH ROW EXECUTE FUNCTION tasfya.append_only();
  CREATE TRIGGER fixed_expenses_no_delete BEFORE DELETE ON tasfya.fixed_expenses FOR EACH ROW EXECUTE FUNCTION tasfya.append_only();
  ` + IMMUTABLE.map((t) => `
  CREATE TRIGGER ${t}_append_only BEFORE UPDATE OR DELETE ON tasfya.${t} FOR EACH ROW EXECUTE FUNCTION tasfya.append_only();
  CREATE TRIGGER ${t}_no_truncate BEFORE TRUNCATE ON tasfya.${t} FOR EACH STATEMENT EXECUTE FUNCTION tasfya.append_only();`).join('\n')
  + ALL_TABLES.map((t) => `
  ALTER TABLE tasfya.${t} ENABLE ROW LEVEL SECURITY;`).join(''),
];
export const SCHEMA_VERSION = MIGRATIONS.length;

/** Never grants anything: removes whatever default rights the hosting platform may give to its public API roles. */
const LOCK_DOWN = `
  REVOKE ALL ON SCHEMA tasfya FROM PUBLIC; REVOKE ALL ON ALL TABLES IN SCHEMA tasfya FROM PUBLIC; REVOKE ALL ON ALL FUNCTIONS IN SCHEMA tasfya FROM PUBLIC;
  DO $$ DECLARE r text; BEGIN
    FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
        EXECUTE format('REVOKE ALL ON SCHEMA tasfya FROM %I', r);
        EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA tasfya FROM %I', r);
        EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA tasfya FROM %I', r);
      END IF;
    END LOOP;
  END $$;`;

/** Create or upgrade the schema. Safe to call from several instances at once (it runs under the writers' lock). */
export async function migrate(driver) {
  const current = async (q) => {
    if (!(await q.get("SELECT to_regclass('tasfya.meta') IS NOT NULL AS ok")).ok) return 0;
    return Number((await q.get("SELECT value FROM tasfya.meta WHERE key = 'schema_version'"))?.value ?? 0);
  };
  const v = await driver.tx('read', current);
  if (v === MIGRATIONS.length) return [v, v];
  return driver.tx('write', async (q) => {
    const from = await current(q);
    if (from > MIGRATIONS.length) throw new Error(`DB schema v${from} is newer than this app (v${MIGRATIONS.length}). Refusing to run.`);
    if (from === 0) await q.exec('CREATE SCHEMA IF NOT EXISTS tasfya; CREATE TABLE tasfya.meta (key text PRIMARY KEY, value text NOT NULL);');
    for (let n = from; n < MIGRATIONS.length; n++) await q.exec(MIGRATIONS[n]);
    await q.exec(LOCK_DOWN);
    await q.run("INSERT INTO tasfya.meta (key, value) VALUES ('schema_version', $1) ON CONFLICT (key) DO UPDATE SET value = excluded.value", String(MIGRATIONS.length));
    return [from, MIGRATIONS.length];
  });
}

/** One statement inserts any number of rows; column types come from the table itself. Table names are constants. */
export const insertRows = (q, table, rows) => q.run(`INSERT INTO tasfya.${table} SELECT * FROM jsonb_populate_recordset(NULL::tasfya.${table}, $1::text::jsonb)`,
  JSON.stringify(rows, (_, x) => (typeof x === 'bigint' ? x.toString() : x)));

export const WRITE_LOCK = 'SELECT pg_advisory_xact_lock(7242026)';
