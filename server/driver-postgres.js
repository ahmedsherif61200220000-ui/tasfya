// The real database, through postgres.js (pinned in package.json and in the function's import map).
import postgres from 'postgres';
import { WRITE_LOCK } from './db.js';

const LIMITS = "SET LOCAL statement_timeout = '30s'; SET LOCAL idle_in_transaction_session_timeout = '30s'";

export function openPostgres(url, options = {}) {
  const sql = postgres(url, {
    max: 3, idle_timeout: 20, connect_timeout: 15, prepare: false, onnotice: () => {},
    types: { bigint: postgres.BigInt }, connection: { application_name: 'tasfya' }, ...options,
  });
  const wrap = (t) => ({
    all: async (s, ...p) => [...await t.unsafe(s, p)],
    get: async (s, ...p) => (await t.unsafe(s, p))[0],
    run: async (s, ...p) => ({ changes: (await t.unsafe(s, p)).count }),
    exec: (s) => t.unsafe(s),
  });
  return {
    ...wrap(sql),
    tx: (mode, fn) => sql.begin(mode === 'write' ? '' : 'isolation level repeatable read read only', async (t) => {
      const q = wrap(t);
      await q.exec(LIMITS); // per transaction, so they also work behind a connection pooler
      if (mode === 'write') await q.exec(WRITE_LOCK);
      return fn(q);
    }),
    close: () => sql.end({ timeout: 5 }),
  };
}
