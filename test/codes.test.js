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

import { principalFromProfit, monthlyProfit, parseRate } from '../shared/money.js';
import { withAmount, sheetToRows, normalizeImportRow, importRequest } from '../shared/import.js';
const P = (pounds) => BigInt(pounds) * 100n;
test('capital from the monthly profit: the round capital is found, and it always gives back exactly that profit', () => {
  const r = (profit, rate) => principalFromProfit(P(profit), parseRate(rate));
  assert.equal(r(160, '1.6').principal, P(10000));
  assert.equal(r(1012, '1.6').principal, P(63250));
  assert.equal(r(1000, '3.2').principal, P(31250));
  assert.equal(r(800, '1.6').principal, P(50000));
  assert.equal(r(1600, '3.2').principal, P(50000));
  const one = r(1012, '1.6'); assert.ok(one.min <= P(63219) && one.max >= P(63281) && one.min > P(63200));
  for (const rate of ['1.6', '3.2', '2', '0.5', '1.25', '7']) {
    const ppm = parseRate(rate);
    for (let profit = 1; profit < 5000; profit += 7) {
      let got; try { got = principalFromProfit(P(profit), ppm); } catch (e) { assert.equal(e.code, 'PROFIT_NO_PRINCIPAL'); continue; }
      assert.equal(monthlyProfit(got.principal, ppm), P(profit), `${profit} @ ${rate}`);
      assert.equal(monthlyProfit(got.min, ppm), P(profit)); assert.equal(monthlyProfit(got.max, ppm), P(profit));
      assert.notEqual(monthlyProfit(got.min - 100n, ppm), P(profit), 'min is the smallest'); assert.notEqual(monthlyProfit(got.max + 100n, ppm), P(profit), 'max is the largest');
      assert.equal(got.principal % 100n, 0n, 'whole pounds');
    }
  }
  assert.throws(() => principalFromProfit(P(0), parseRate('1.6')), { code: 'PROFIT_INVALID' });
  assert.throws(() => principalFromProfit(1050n, parseRate('1.6')), { code: 'PROFIT_INVALID' }); // 10.50: profits are whole pounds
  assert.equal(principalFromProfit(P(1), parseRate('100')).principal, P(1)); // up to 100% every whole profit has a capital
});
test('import: a monthly-profit column can replace the amount; the server is sent an ordinary amount', () => {
  const opts = { today: '2026-12-20', payoutDay: 1 };
  const { rows, missing } = sheetToRows([['الاسم', 'الربح الشهري', 'النسبة الشهرية %', 'التاريخ', 'الصرف', 'التصفية'],
    ['ألف', '800', '1.6', '15/10/2026', 'شهري', '6'], ['باء', '١٠١٢', '1.6', '15/10/2026', 'شهري', '6'], ['جيم', '10.5', '1.6', '15/10/2026', 'شهري', '6']]);
  assert.deepEqual(missing, []);
  assert.equal(rows[0].amount, '50000'); assert.match(rows[0].depositNote, /^رأس المال محسوب من الربح الشهري \(أي مبلغ من 49,969 إلى 50,031/);
  assert.equal(rows[1].amount, '63250'); assert.match(rows[1].depositNote, /من 63,219 إلى 63,281/);
  assert.deepEqual(normalizeImportRow(rows[2], opts).errors, [{ field: 'monthlyProfit', code: 'PROFIT_INVALID' }]);
  const v = normalizeImportRow(rows[0], opts).value; assert.equal(v.principal, P(50000));
  assert.equal(importRequest([{ name: 'ألف', rows: [v] }], rows)[0].rows[0].amount, '50000');
  assert.deepEqual(sheetToRows([['الاسم', 'النسبة', 'التاريخ', 'الصرف', 'التصفية'], ['x']]).missing, ['المبلغ']);
  assert.equal(withAmount({ amount: '50000', monthlyProfit: '800', rate: '1.6' }).profitError, undefined, 'both, agreeing');
  assert.equal(withAmount({ amount: '50000', monthlyProfit: '900', rate: '1.6' }).profitError, 'PROFIT_MISMATCH');
  assert.equal(withAmount({ amount: '50000', rate: '1.6' }).amountFromProfit, undefined);
});
import { capitalChoices } from '../shared/money.js';
test('a known profit offers the exact capital and the nearest round ones, each with its own real profit', () => {
  const c = capitalChoices(P(1590), parseRate('1.6')).map((o) => [o.principal / 100n, o.profit / 100n, o.exact]);
  assert.deepEqual(c, [[99375n, 1590n, true], [99000n, 1584n, false], [100000n, 1600n, false]]);
  assert.deepEqual(capitalChoices(P(1600), parseRate('1.6')).map((o) => o.principal / 100n), [100000n]);
});
