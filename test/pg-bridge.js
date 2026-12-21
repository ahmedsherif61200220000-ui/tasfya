// Lets the real driver (postgres.js, over TCP) talk to the Postgres that runs inside Node, so the code used on
// Supabase is tested here too. One connection at a time, like PGlite itself.
import net from 'node:net';
import { openPglite } from '../server/driver-pglite.js';
import { openPostgres } from '../server/driver-postgres.js';

/** Address of a new empty database that speaks the real protocol. */
export async function bridgeUrl() {
  const { db } = await openPglite();
  const server = net.createServer((sock) => {
    let chain = Promise.resolve(), buf = Buffer.alloc(0), started = false;
    sock.on('error', () => {});
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) { // cut the stream into whole protocol messages: length is at 0 for the first one, after the type later
        const at = started ? 1 : 0;
        if (buf.length < at + 4) return;
        const len = buf.readInt32BE(at) + at;
        if (buf.length < len) return;
        const msg = Uint8Array.from(buf.subarray(0, len)); buf = buf.subarray(len); started = true;
        if (msg[0] === 0x58) return; // Terminate
        chain = chain.then(async () => { const r = await db.execProtocolRaw(msg); if (r.length) sock.write(r); }).catch((e) => sock.destroy(e));
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  server.unref();
  return `postgres://postgres:x@127.0.0.1:${server.address().port}/postgres`;
}
export const openBridge = async () => openPostgres(await bridgeUrl(), { max: 1, idle_timeout: 0, max_lifetime: null });
