// Local, PIN-protected storage on the phone (IndexedDB + WebCrypto).
// Holds: the session token (needed by the server for every request), the names key, the last data snapshot for
// offline reading, and drafts. Everything is AES-GCM encrypted with a key derived from the PIN (PBKDF2-SHA256).
const DB_NAME = 'tasfya-local', STORE = 'kv', ITER = 600_000, MAX_PIN_TRIES = 5;
let key = null; // CryptoKey in memory only while unlocked

function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function raw(mode, fn) {
  const db = await idb();
  return new Promise((res, rej) => {
    const t = db.transaction(STORE, mode); const s = t.objectStore(STORE);
    const r = fn(s); t.oncomplete = () => res(r?.result); t.onerror = () => rej(t.error);
  });
}
const rget = (k) => raw('readonly', (s) => s.get(k));
const rput = (k, v) => raw('readwrite', (s) => s.put(v, k));
const rdel = (k) => raw('readwrite', (s) => s.delete(k));
const rclear = () => raw('readwrite', (s) => s.clear());

async function deriveKey(pin, salt) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ITER }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function enc(value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(value)));
  return { iv, ct: new Uint8Array(ct) };
}
async function dec(box, k = key) {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: box.iv }, k, box.ct);
  return JSON.parse(new TextDecoder().decode(pt));
}

export const hasPin = async () => !!(await rget('pin-salt'));
export const isUnlocked = () => !!key;
export function lock() { key = null; }

/** First set-up after login: choose a PIN; stores the session {token, user, names} under it. */
export async function setupPin(pin, session) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  key = await deriveKey(pin, salt);
  await rput('pin-salt', salt);
  await rput('check', await enc('ok'));
  await rput('session', await enc(session));
  await rput('pin-tries', 0);
}

/** Returns session data, or throws 'BAD_PIN'; after 5 wrong PINs everything local is erased. */
export async function unlock(pin) {
  const salt = await rget('pin-salt');
  if (!salt) throw new Error('NO_PIN');
  const k = await deriveKey(pin, salt);
  try {
    await dec(await rget('check'), k);
  } catch {
    const tries = ((await rget('pin-tries')) ?? 0) + 1;
    if (tries >= MAX_PIN_TRIES) { await wipe(); throw new Error('WIPED'); }
    await rput('pin-tries', tries);
    throw new Error('BAD_PIN');
  }
  key = k;
  await rput('pin-tries', 0);
  return dec(await rget('session'));
}
export async function changePin(newPin) {
  const session = await dec(await rget('session'));
  const snapshot = await getSecret('snapshot');
  const drafts = await getSecret('drafts');
  const head = await getSecret('head');
  await setupPin(newPin, session);
  if (head) await putSecret('head', head);
  if (snapshot) await putSecret('snapshot', snapshot);
  if (drafts) await putSecret('drafts', drafts);
}
export async function wipe() { key = null; await rclear(); }
export async function pinTriesLeft() { return MAX_PIN_TRIES - ((await rget('pin-tries')) ?? 0); }

export async function putSecret(name, value) { if (!key) return; await rput('s:' + name, await enc(value)); }
export async function getSecret(name) { if (!key) return null; const box = await rget('s:' + name); return box ? dec(box) : null; }
export async function delSecret(name) { await rdel('s:' + name); }

// Offline snapshot of GET responses (read-only use when there is no internet)
export async function cacheResponse(url, data) {
  const snap = (await getSecret('snapshot')) ?? {};
  snap[url] = { at: new Date().toISOString(), data };
  const keys = Object.keys(snap);
  if (keys.length > 60) for (const k of keys.sort((a, b) => snap[a].at.localeCompare(snap[b].at)).slice(0, keys.length - 60)) delete snap[k];
  await putSecret('snapshot', snap);
}
export async function cachedResponse(url) { return ((await getSecret('snapshot')) ?? {})[url] ?? null; }

/**
 * Newest row of the audit log this phone has seen. The log only grows: if the server ever shows a shorter one, or
 * another row in that place, records were removed behind the app's back. Returns false in the first case.
 */
export async function rememberHead(head) {
  const seen = await getSecret('head');
  if (seen && head.seq < seen.seq) return false;
  await putSecret('head', head);
  return true;
}
export const seenHead = () => getSecret('head');

// Drafts: saved offline, confirmed only online by an explicit action
export async function listDrafts() { return (await getSecret('drafts')) ?? []; }
export async function saveDraft(d) { const all = await listDrafts(); all.push({ ...d, id: crypto.randomUUID(), savedAt: new Date().toISOString() }); await putSecret('drafts', all); }
export async function removeDraft(id) { await putSecret('drafts', (await listDrafts()).filter((d) => d.id !== id)); }
