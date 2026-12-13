// Cryptographic primitives, all from node:crypto (OpenSSL). No home-made algorithms.
import crypto from 'node:crypto';

const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 64, maxmem: 128 * 1024 * 1024 };

export function randomId() { return crypto.randomUUID(); }
export function randomToken(bytes = 32) { return crypto.randomBytes(bytes).toString('base64url'); }
export function sha256(data) { return crypto.createHash('sha256').update(data).digest('hex'); }
export function hmac(key, data) { return crypto.createHmac('sha256', key).update(data).digest('hex'); }
export function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// ---------- passwords (scrypt) ----------
export function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 10 || password.length > 256) throw new Error('PASSWORD_POLICY');
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(password.normalize('NFKC'), salt, SCRYPT.keylen, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${h.toString('base64')}`;
}
export function verifyPassword(password, stored) {
  const [alg, N, r, p, salt, hash] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(hash, 'base64');
  const got = crypto.scryptSync(String(password).normalize('NFKC'), Buffer.from(salt, 'base64'), expected.length, { N: +N, r: +r, p: +p, maxmem: SCRYPT.maxmem });
  return crypto.timingSafeEqual(expected, got);
}
// Used to spend the same time when the user does not exist (no user enumeration by timing).
const DUMMY = hashPassword('dummy-password-for-timing');
export function burnPasswordTime(password) { verifyPassword(password, DUMMY); }

// ---------- TOTP (RFC 6238, SHA-1, 30 s, 6 digits: what authenticator apps support) ----------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) { value = (value << 8) | byte; bits += 8; while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
export function base32Decode(s) {
  const clean = String(s).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, value = 0; const out = [];
  for (const ch of clean) { value = (value << 5) | B32.indexOf(ch); bits += 5; if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
export function newTotpSecret() { return base32Encode(crypto.randomBytes(20)); }
export function totpAt(secretB32, step) {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', base32Decode(secretB32)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const code = ((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).toString().padStart(6, '0');
  return code;
}
/** Returns the matched time step (for replay protection) or null. Accepts +/- 1 step of clock drift. */
export function verifyTotp(secretB32, code, lastUsedStep = -1, now = Date.now()) {
  if (!/^\d{6}$/.test(String(code))) return null;
  const step = Math.floor(now / 1000 / 30);
  for (const s of [step - 1, step, step + 1]) {
    if (s <= lastUsedStep) continue;
    if (safeEqual(totpAt(secretB32, s), code)) return s;
  }
  return null;
}
export function totpUri(secretB32, username, issuer = 'Tasfya') {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(username)}?secret=${secretB32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

// ---------- symmetric encryption (AES-256-GCM) ----------
export function encrypt(key, plaintext, aad = '') {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plaintext), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}
export function decrypt(key, blob, aad = '') {
  const iv = blob.subarray(0, 12), tag = blob.subarray(12, 28), ct = blob.subarray(28);
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}

// ---------- key hierarchy: one master secret (the paper recovery code) -> purpose keys (HKDF) ----------
export function deriveKeys(master) {
  const k = (info) => Buffer.from(crypto.hkdfSync('sha256', master, Buffer.from('tasfya-v1'), Buffer.from(info), 32));
  return { audit: k('audit-hmac'), field: k('field-encryption'), backup: k('backup-encryption'), fingerprint: sha256(k('fingerprint')).slice(0, 16) };
}
/** Recovery code: the 32-byte master secret as grouped base32, with a 4-char checksum. */
export function masterToRecoveryCode(master) {
  const b = base32Encode(master);
  const sum = base32Encode(crypto.createHash('sha256').update(master).digest()).slice(0, 4);
  return (b + sum).match(/.{1,4}/g).join('-');
}
export function recoveryCodeToMaster(code) {
  const clean = String(code).toUpperCase().replace(/[^A-Z2-7]/g, '');
  const body = clean.slice(0, -4), sum = clean.slice(-4);
  const master = base32Decode(body).subarray(0, 32);
  if (master.length !== 32) throw new Error('RECOVERY_CODE_INVALID');
  const expected = base32Encode(crypto.createHash('sha256').update(master).digest()).slice(0, 4);
  if (expected !== sum) throw new Error('RECOVERY_CODE_CHECKSUM');
  return master;
}
