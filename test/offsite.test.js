import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { readOffsiteSync } from '../server/backup.js';

test('off-site upload state: never ran, ok, failed, stale, garbage', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offsite-'));
  const put = (o) => fs.writeFileSync(path.join(dir, 'offsite-state.json'), typeof o === 'string' ? o : JSON.stringify(o));
  const now = new Date('2026-12-13T12:00:00Z');
  assert.deepEqual(readOffsiteSync(dir, now), { ok: false, at: null, error: 'NEVER_RAN' });
  put({ ok: true, at: '2026-12-13T11:00:00Z', files: 3 });
  assert.deepEqual(readOffsiteSync(dir, now), { ok: true, at: '2026-12-13T11:00:00.000Z', error: null });
  put({ ok: false, at: '2026-12-13T11:00:00Z', error: 'upload error' });
  assert.equal(readOffsiteSync(dir, now).error, 'upload error');
  put({ ok: true, at: '2026-12-12T09:00:00Z' });
  assert.deepEqual(readOffsiteSync(dir, now), { ok: false, at: '2026-12-12T09:00:00.000Z', error: 'STALE' });
  put('not json'); assert.equal(readOffsiteSync(dir, now).error, 'NEVER_RAN');
  put({ ok: true, at: 'yesterday' }); assert.equal(readOffsiteSync(dir, now).error, 'NEVER_RAN');
  fs.rmSync(dir, { recursive: true });
});

test('the version shown in Settings matches package.json', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const views = fs.readFileSync(new URL('../public/js/views.js', import.meta.url), 'utf8');
  assert.ok(views.includes(`'الإصدار ${pkg.version}'`), 'update the version text in views.js');
});
