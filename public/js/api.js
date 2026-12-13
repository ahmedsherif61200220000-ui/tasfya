// Talks to the server. Writes carry an Idempotency-Key, so a retry after a dropped connection never
// records an operation twice. Reads are cached (encrypted) for offline viewing.
import * as store from './store.js';

let proof = null;
export const setProof = (p) => { proof = p; };
export const state = { online: navigator.onLine, lastSync: null, fromCache: false };
const listeners = new Set();
export const onState = (fn) => listeners.add(fn);
const emit = () => listeners.forEach((fn) => fn(state));
addEventListener('online', () => { state.online = true; emit(); });
addEventListener('offline', () => { state.online = false; emit(); });

export class ApiError extends Error { constructor(code, status, details) { super(code); this.code = code; this.status = status; this.details = details; } }

async function call(method, url, body, idemKey) {
  const headers = { 'content-type': 'application/json' };
  if (proof) headers['x-session-proof'] = proof;
  if (method !== 'GET') headers['idempotency-key'] = idemKey ?? crypto.randomUUID();
  let res;
  try {
    res = await fetch(url, { method, headers, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}), credentials: 'same-origin', cache: 'no-store' });
  } catch {
    state.online = false; emit();
    throw new ApiError(navigator.onLine ? 'NETWORK' : 'OFFLINE', 0);
  }
  if (!state.online) { state.online = true; emit(); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && url !== '/api/auth/login') onUnauthorized?.();
    throw new ApiError(data.error ?? 'INTERNAL', res.status, data.details);
  }
  return data;
}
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
    if (e.code === 'OFFLINE' || e.code === 'NETWORK') {
      const c = await store.cachedResponse(url);
      if (c) { state.fromCache = c.at; emit(); return c.data; }
    }
    throw e;
  }
}
/** Write: never queued silently. If offline, the caller offers to save a draft. */
export function post(url, body, idemKey) { return call('POST', url, body, idemKey); }
export function patch(url, body) { return call('PATCH', url, body); }
export function login(body) { return call('POST', '/api/auth/login', body); }
