// Exact money arithmetic. Amounts are BigInt piasters (1 EGP = 100 piasters).
// Rates are BigInt "ppm" (parts per million): 1.6% = 0.016 = 16000 ppm.
// No floating point is ever used for money. Shared by server and browser.

export const PIASTERS_PER_UNIT = 100n;
export const PPM = 1_000_000n;
export const MAX_AMOUNT = 10n ** 17n; // 1e15 EGP: sanity cap, far above any real figure

const ARABIC_DIGITS = { '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4', '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
  '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4', '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9' };

/** Convert Arabic-Indic / Persian digits and Arabic separators to ASCII; drop spaces. Keeps commas. */
export function normalizeDigits(s) {
  return String(s)
    .replace(/[٠-٩۰-۹]/g, (d) => ARABIC_DIGITS[d])
    .replace(/[٫]/g, '.')
    .replace(/[٬]/g, ',')
    .replace(/[\s  ‏‎]/g, '');
}

/**
 * Integer division rounded half away from zero (the explicit rounding policy).
 * @param {bigint} num @param {bigint} den (> 0)
 */
export function divRound(num, den) {
  if (typeof num !== 'bigint' || typeof den !== 'bigint') throw new TypeError('divRound needs BigInt');
  if (den <= 0n) throw new RangeError('denominator must be positive');
  const neg = num < 0n;
  const a = neg ? -num : num;
  const q = a / den;
  const r = a % den;
  const rounded = r * 2n >= den ? q + 1n : q;
  return neg ? -rounded : rounded;
}

/** Parse a user-entered amount ("100,000.50", "١٠٠٠٠٠") into piasters. Throws on invalid input. */
export function parseMoney(input) {
  let s = normalizeDigits(input);
  // Commas are accepted only as correct thousands grouping ("100,000"); "100,5" is ambiguous and rejected.
  if (s.includes(',')) {
    if (!/^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(s)) throw new MoneyError('INVALID_AMOUNT');
    s = s.replace(/,/g, '');
  }
  if (!/^\d{1,16}(\.\d{1,2})?$/.test(s)) throw new MoneyError('INVALID_AMOUNT');
  const [whole, frac = ''] = s.split('.');
  const v = BigInt(whole) * PIASTERS_PER_UNIT + BigInt((frac + '00').slice(0, 2));
  if (v > MAX_AMOUNT) throw new MoneyError('AMOUNT_TOO_LARGE');
  return v;
}

/** Parse a monthly percentage ("1.6") into ppm. Up to 4 decimals. A comma ("1,6") is rejected, never read as 16. */
export function parseRate(input) {
  const s = normalizeDigits(input).replace(/[%٪]/g, '');
  if (s.includes(',') || s.includes('،')) throw new MoneyError('RATE_USE_DOT');
  if (!/^\d{1,3}(\.\d{1,4})?$/.test(s)) throw new MoneyError('INVALID_RATE');
  const [whole, frac = ''] = s.split('.');
  const ppm = BigInt(whole) * 10000n + BigInt((frac + '0000').slice(0, 4));
  if (ppm <= 0n || ppm > 1_000_000n) throw new MoneyError('RATE_OUT_OF_RANGE');
  return ppm;
}

/** Format piasters as "100,000" or "1,234.50" (Western digits by default). */
export function formatMoney(piasters, { digits = 'latn', sign = false } = {}) {
  const v = BigInt(piasters);
  const neg = v < 0n;
  const a = neg ? -v : v;
  const whole = (a / PIASTERS_PER_UNIT).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = a % PIASTERS_PER_UNIT;
  let out = frac === 0n ? whole : `${whole}.${frac.toString().padStart(2, '0')}`;
  if (neg) out = '-' + out; else if (sign && v > 0n) out = '+' + out;
  if (digits === 'arab') out = out.replace(/\d/g, (d) => '٠١٢٣٤٥٦٧٨٩'[d]).replace(/,/g, '٬').replace(/\./g, '٫');
  return out;
}

/** Format ppm as a percentage string: 16000n -> "1.6". */
export function formatRate(ppm) {
  const v = BigInt(ppm);
  const whole = v / 10000n;
  const frac = (v % 10000n).toString().padStart(4, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** Monthly profit for a base amount at a monthly rate, rounded to the nearest whole pound (half up). */
export function monthlyProfit(base, ratePpm) {
  if (base < 0n) throw new RangeError('base must be >= 0');
  return divRound(base * ratePpm, PPM * PIASTERS_PER_UNIT) * PIASTERS_PER_UNIT;
}

/**
 * The other way round, for when only the monthly profit is known. Profits are rounded to the pound, so a range of
 * capitals (in whole pounds) gives the same profit; the roundest one in that range is chosen (capitals are usually
 * round numbers), the nearest to the exact quotient among equals. Throws PROFIT_INVALID / PROFIT_NO_PRINCIPAL.
 * Returns { principal, min, max } in piasters; min === max when the profit allows only one capital.
 */
export function principalFromProfit(profit, ratePpm) {
  if (typeof profit !== 'bigint' || profit <= 0n || profit % PIASTERS_PER_UNIT !== 0n) throw new MoneyError('PROFIT_INVALID');
  if (typeof ratePpm !== 'bigint' || ratePpm <= 0n) throw new MoneyError('INVALID_RATE');
  const q = profit / PIASTERS_PER_UNIT, ceil = (a, b) => (a + b - 1n) / b;
  // whole pounds x whose rounded profit is q:  q*PPM - PPM/2 <= x*rate < q*PPM + PPM/2
  const lo = ceil(q * PPM - PPM / 2n, ratePpm), hi = ceil(q * PPM + PPM / 2n, ratePpm) - 1n;
  if (lo > hi) throw new MoneyError('PROFIT_NO_PRINCIPAL');
  const exact = divRound(q * PPM, ratePpm);
  let best = exact < lo ? lo : exact > hi ? hi : exact;
  // a capital that gives the profit with nothing left over is the one meant; otherwise the roundest one
  if ((q * PPM) % ratePpm !== 0n) for (const step of [100000n, 10000n, 5000n, 1000n, 500n, 100n, 50n, 10n]) {
    const below = (best / step) * step, above = below + step;
    const fits = [below, above].filter((x) => x >= lo && x <= hi && x > 0n);
    if (fits.length) { best = fits.sort((a, b) => Number((a > exact ? a - exact : exact - a) - (b > exact ? b - exact : exact - b)))[0]; break; }
  }
  const p = (x) => x * PIASTERS_PER_UNIT;
  if (monthlyProfit(p(best), ratePpm) !== profit) throw new MoneyError('PROFIT_NO_PRINCIPAL'); // never expected; checked anyway
  return { principal: p(best), min: p(lo), max: p(hi) };
}

/**
 * Capitals to offer for a known monthly profit: the one giving exactly that profit, then the nearest round thousands
 * (1,000 / 5,000 / 10,000), each with the profit it really gives. The admin chooses; the profit is always capital x rate.
 */
export function capitalChoices(profit, ratePpm) {
  const exact = principalFromProfit(profit, ratePpm).principal, list = [exact];
  for (const step of [1000n, 5000n, 10000n].map((x) => x * PIASTERS_PER_UNIT)) {
    const near = divRound(exact, step) * step;
    if (near > 0n && !list.includes(near)) list.push(near);
  }
  return list.map((principal) => ({ principal, profit: monthlyProfit(principal, ratePpm), exact: principal === exact }));
}

export class MoneyError extends Error {
  constructor(code) { super(code); this.code = code; }
}

/** JSON helpers: BigInt travels as decimal strings. */
export const toJSONSafe = (v) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x)));
