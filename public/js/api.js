// Talks to the server. Personal texts are encrypted here on the way out and decrypted on the way in (vault.js).
// Writes carry an Idempotency-Key, so a retry after a dropped connection never records an operation twice.
// Reads are cached (encrypted with the PIN) for offline viewing.
import * as store from './store.js';
import * as vault from './vault.js';
import { API } from './config.js';
import { normalizePhone } from '../shared/import.js';

let token = null;
export const setToken = (t) => { token = t; };
export const state = { online: navigator.onLine, lastSync: null, fromCache: false };
const listeners = new Set();
export const onState = (fn) => listeners.add(fn);
const emit = () => listeners.forEach((fn) => fn(state));
addEventListener('online', () => { state.online = true; emit(); });
addEventListener('offline', () => { state.online = false; emit(); });

export class ApiError extends Error { constructor(code, status, details) { super(code); this.code = code; this.status = status; this.details = details; } }

/** The server cannot read personal texts, so their rules are checked here, before they are encrypted. */
const bad = (code) => { throw new ApiError(code, 0); };
const RULES = {
  name: (v) => { const s = String(v ?? '').trim().replace(/\s+/g, ' '); return s.length < 2 || s.length > 120 ? bad('INVALID_NAME') : s; },
  phone: (v) => { const p = normalizePhone(v); return p === undefined ? bad('INVALID_PHONE') : p; },
  notes: (v) => { const s = String(v ?? '').trim(); return s.length > 2000 ? bad('INVALID_NOTES') : s || null; },
  note: (v) => { const s = String(v ?? '').trim(); return s.length > 500 ? bad('INVALID_NOTE') : s || null; },
  reason: (v) => { const s = String(v ?? '').trim(); return s.length < 3 ? bad('REASON_REQUIRED') : s.slice(0, 500); },
};
const checkTexts = (body) => Object.fromEntries(Object.entries(body).map(([k, v]) => [k, RULES[k] && v !== undefined ? RULES[k](v) : v]));

async function send(method, url, body, idemKey) {
  const headers = {};
  if (token) headers['x-session'] = token;
  if (method !== 'GET') { headers['content-type'] = 'application/json'; headers['idempotency-key'] = idemKey ?? crypto.randomUUID(); }
  const payload = method === 'GET' ? undefined : JSON.stringify(await vault.sealBody(checkTexts(body ?? {})));
  let res;
  try { res = await fetch(API + url, { method, headers, body: payload, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' }); } catch {
    state.online = false; emit();
    throw new ApiError(navigator.onLine ? 'NETWORK' : 'OFFLINE', 0);
  }
  if (!state.online) { state.online = true; emit(); }
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    if (e.error === 'UNAUTHENTICATED') onUnauthorized?.();
    throw new ApiError(e.error ?? (res.status >= 500 ? 'SERVER_DOWN' : 'INTERNAL'), res.status, e.details);
  }
  return res;
}
const call = async (...a) => vault.openAll(await (await send(...a)).json());
export let onUnauthorized = null;
export const setOnUnauthorized = (fn) => { onUnauthorized = fn; };

/** GET with offline fallback to the encrypted snapshot. */
export async function get(url) {
  try {
    const data = await call('GET', url);
    state.lastSync = new Date(); state.fromCache = false; emit();
    store.cacheResponse(url, data).catch(() => {});
    return data;
  } catch (e) {
    if (['OFFLINE', 'NETWORK', 'SERVER_DOWN'].includes(e.code)) {
      const c = await store.cachedResponse(url);
      if (c) { state.fromCache = c.at; emit(); return c.data; }
    }
    throw e;
  }
}
/** Write: never queued silently. If offline, the caller offers to save a draft. */
export const post = (url, body, idemKey) => call('POST', url, body, idemKey);
export const patch = (url, body) => call('PATCH', url, body);
export const login = (body) => call('POST', '/api/auth/login', body);
export const download = async (url) => (await send('GET', url)).blob();
