// Postgres inside Node (WebAssembly), for tests and the local demo only. Same SQL as the real database.
import { PGlite } from '@electric-sql/pglite';
import { WRITE_LOCK } from './db.js';

const OPTS = { parsers: { 20: BigInt }, serializers: { 20: String } };
export async function openPglite(dir) {
  const db = await PGlite.create(dir ? { dataDir: dir } : {});
  const wrap = (t) => ({
    all: async (sql, ...p) => (await t.query(sql, p, OPTS)).rows,
    get: async (sql, ...p) => (await t.query(sql, p, OPTS)).rows[0],
    run: async (sql, ...p) => ({ changes: (await t.query(sql, p, OPTS)).affectedRows ?? 0 }),
    exec: (sql) => t.exec(sql),
  });
  return {
    db, ...wrap(db),
    tx: (mode, fn) => db.transaction(async (t) => {
      const q = wrap(t);
      if (mode === 'write') await q.exec(WRITE_LOCK); else await q.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      return fn(q);
    }),
    close: () => db.close(),
  };
}
