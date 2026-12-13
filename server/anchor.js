// Audit-chain anchor: the newest audit row (seq + hash) is also written to a small file outside the database
// after every committed change. If someone later cuts rows off the end of the chain (deleting a payment
// together with its audit rows), the anchored row is missing and the integrity check fails.
// The file is only a tripwire: whoever can rewrite the database file can usually rewrite this one too, which is
// why the same head is also stored in every backup header (and so in the offsite, write-once copies).
import fs from 'node:fs';

export function fileAnchor(file) {
  return {
    read() { try { const a = JSON.parse(fs.readFileSync(file, 'utf8')); return Number.isSafeInteger(a.seq) && typeof a.hash === 'string' ? a : null; } catch { return null; } },
    write({ seq, hash }) {
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ seq, hash, at: new Date().toISOString() }));
      fs.renameSync(tmp, file);
    },
  };
}
