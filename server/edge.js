// Entry point on Supabase Edge Functions (Deno). The function is called `api`, so the app's address is
// https://<project>.supabase.co/functions/v1/api/... and requests arrive here as /api/...
// Secrets come only from the function's environment (set by scripts/setup.js), never from the code.
import { Buffer } from 'node:buffer';
import { openPostgres } from './driver-postgres.js';
import { createApp } from './app.js';
import { deriveKeys } from './crypto.js';

const env = (name) => globalThis.Deno.env.get(name);
let app = null, startedWith = null;
function start() {
  const master = env('TASFYA_MASTER');
  if (!/^[0-9a-f]{40}$/.test(master ?? '')) return null; // deployed, but the set-up is not finished
  return createApp({ driver: openPostgres(env('SUPABASE_DB_URL')), keys: deriveKeys(Buffer.from(master, 'hex')), allowedOrigins: [env('TASFYA_ORIGIN')] });
}
export async function handler(req) {
  const master = env('TASFYA_MASTER');
  if (!app || master !== startedWith) { app = start(); startedWith = master; } // replaced only by scripts/setup.js, before the first account
  if (!app) return new Response('{"error":"NOT_CONFIGURED"}', { status: 503, headers: { 'Content-Type': 'application/json' } });
  const url = new URL(req.url);
  if (!url.pathname.startsWith('/functions/v1/')) return app(req);
  url.pathname = url.pathname.slice('/functions/v1'.length);
  return app(new Request(url, req));
}
globalThis.Deno?.serve(handler);
