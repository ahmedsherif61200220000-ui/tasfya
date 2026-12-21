import test from 'node:test';
import assert from 'node:assert/strict';
import { secretToCode, codeToSecret, codeProblem, cleanCode, onlyDigits } from '../shared/codes.js';
import { codeText, clockText } from '../public/js/texts.js';

test('a wrong clock is reported, a right one and an unknown one are not', () => {
  for (const off of [0, 30e3, -30e3, NaN]) assert.equal(clockText(off), null);
  assert.match(clockText(6 * 36e5), /متقدمة \(حوالي 6 ساعة/); assert.match(clockText(-5 * 60e3), /متأخرة \(حوالي 5 دقيقة/);
});
test('the six digits survive a paste from an authenticator app', () => {
  for (const pasted of ['123456', '123 456', ' 123\u00a0456\n', '123-456', '١٢٣ ٤٥٦', '1234567']) assert.equal(onlyDigits(pasted, 6), '123456', pasted);
  assert.equal(onlyDigits('12 34', 6), '1234'); assert.equal(onlyDigits(null, 6), '');
});
const bytes = Uint8Array.from({ length: 20 }, (_, i) => i * 13 & 255);
test('paper codes: a slip is explained on the phone; small letters, spaces, Arabic digits and look-alikes are accepted', async () => {
  const code = await secretToCode(bytes, 'recovery');
  const arabic = code.toLowerCase().replaceAll('-', ' ').replace(/[2-7]/g, (d) => '٠١٢٣٤٥٦٧٨٩'[d]);
  assert.match(code, /[2-7]/); // otherwise the line above proves nothing
  for (const typed of [code, arabic, code.replaceAll('O', '0').replaceAll('I', '1').replaceAll('B', '8'), '\n' + code + ' ']) {
    assert.equal(await codeProblem(typed, 'recovery'), null, typed);
    assert.deepEqual(await codeToSecret(cleanCode(typed), 'recovery'), bytes);
  }
  assert.deepEqual(await codeProblem(code.slice(0, -1), 'recovery'), { code: 'CODE_LENGTH', typed: 35 });
  assert.deepEqual(await codeProblem('', 'recovery'), { code: 'CODE_LENGTH', typed: 0 });
  for (let i = 0; i < code.length; i++) if (code[i] !== '-') {
    const p = await codeProblem(code.slice(0, i) + (code[i] === 'K' ? 'M' : 'K') + code.slice(i + 1), 'recovery');
    assert.deepEqual(p, { code: 'CODE_TYPO' });
  }
  assert.deepEqual(await codeProblem(code, 'names'), { code: 'CODE_OTHER' });
  for (const kind of ['recovery', 'names']) for (const c of ['CODE_LENGTH', 'CODE_TYPO', 'CODE_OTHER']) assert.match(codeText({ code: c, typed: 3 }, kind), /[ء-ي]/);
});
