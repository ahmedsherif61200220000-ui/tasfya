// Encryption of personal texts (names, phones, notes, reasons) on the phone, before anything is sent.
// The key comes from the NAMES code that only the admins hold on paper; it is never sent to any server.
// Standard building blocks only (WebCrypto): HKDF-SHA-256 for the key, AES-256-GCM with a random nonce per text.
// Format: "e1." + base64url(nonce(12) | ciphertext+tag). Texts are padded to a multiple of 32 bytes, so the length of
// a name does not show. Amounts, dates and rates are not encrypted: the server calculates with them.
const enc = new TextEncoder(), dec = new TextDecoder();
const AAD = enc.encode('tasfya-text-v1'), PREFIX = 'e1.', PAD = 32, CHECK = 'tasfya names key';
const TOKEN = /e1\.[A-Za-z0-9_-]{80,}/g;
export const UNREADABLE = '⚠ نص لا يمكن فكّه';

let key = null;
let cache = new Map(); // ciphertext -> text, in memory only, dropped on lock
export const hasKey = () => !!key;
export function lock() { key = null; cache = new Map(); }

async function derive(secret) {
  const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode('tasfya-names-v1'), info: enc.encode('aes-256-gcm') }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
/** secret: the 20 bytes of the names code. */
export async function unlock(secret) { key = await derive(secret); cache = new Map(); }

const toB64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 8192) s += String.fromCharCode(...u8.subarray(i, i + 8192)); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const fromB64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function sealWith(k, text) {
  const raw = enc.encode(text);
  const padded = new Uint8Array(Math.ceil((raw.length + 1) / PAD) * PAD); // at least one 0 byte after the text
  padded.set(raw);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: AAD }, k, padded));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
  return PREFIX + toB64(out);
}
async function openWith(k, token) {
  const b = fromB64(token.slice(PREFIX.length));
  const pt = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.subarray(0, 12), additionalData: AAD }, k, b.subarray(12)));
  let n = pt.length; while (n > 0 && pt[n - 1] === 0) n--;
  return dec.decode(pt.subarray(0, n));
}
export async function seal(text) {
  if (!key) throw Object.assign(new Error('NAMES_KEY_MISSING'), { code: 'NAMES_KEY_MISSING' });
  return sealWith(key, String(text).replace(/\0/g, ''));
}
async function openToken(token) {
  if (cache.has(token)) return cache.get(token);
  let text; try { text = await openWith(key, token); } catch { text = UNREADABLE; }
  cache.set(token, text);
  return text;
}

/** Decrypt every sealed text found anywhere in a reply (also inside the audit log's JSON details). */
export async function openAll(v) {
  if (!key) return v;
  const tokens = new Set();
  const collect = (x) => {
    if (typeof x === 'string') { if (x.includes(PREFIX)) for (const t of x.match(TOKEN) ?? []) tokens.add(t); }
    else if (x && typeof x === 'object') for (const y of Object.values(x)) collect(y);
  };
  collect(v);
  if (!tokens.size) return v;
  await Promise.all([...tokens].map(openToken));
  const put = (x) => {
    if (typeof x === 'string') return x.includes(PREFIX) ? x.replace(TOKEN, (t) => cache.get(t) ?? t) : x;
    if (Array.isArray(x)) return x.map(put);
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, put(y)]));
    return x;
  };
  return put(v);
}

/** A known text encrypted with the key: kept on the server so that a phone can tell whether a typed code is the right one. */
export const makeCheck = async (secret) => sealWith(await derive(secret), CHECK);
export async function checkSecret(secret, check) { try { return (await openWith(await derive(secret), check)) === CHECK; } catch { return false; } }

/** The only place that decides what leaves the phone encrypted. Any of these fields, at any depth of a request. */
export const SEALED_FIELDS = new Set(['name', 'phone', 'notes', 'note', 'depositNote', 'reason', 'companyName']);
export async function sealBody(v) {
  if (Array.isArray(v)) return Promise.all(v.map(sealBody));
  if (!v || typeof v !== 'object') return v;
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = SEALED_FIELDS.has(k) && typeof x === 'string' && x !== '' ? await seal(x) : await sealBody(x);
  return out;
}
