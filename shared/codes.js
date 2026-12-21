// Paper codes: a 20-byte (160-bit) secret written as 9 groups of 4 letters/digits (RFC 4648 base32 + checksum).
// Two different codes exist and are kept on paper:
//   - the RECOVERY code (server): account set-up, password reset and opening backups
//   - the NAMES code (phones only, never sent to any server): decrypts names, phones and notes
// Works in the browser, Node and Deno (WebCrypto).
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const SECRET_BYTES = 20;

export function base32Encode(bytes) {
  let bits = 0, value = 0, out = '';
  for (const b of bytes) { value = ((value << 8) | b) & 0xffff; bits += 8; while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
export function base32Decode(s) {
  let bits = 0, value = 0; const out = [];
  for (const ch of String(s).toUpperCase().replace(/[^A-Z2-7]/g, '')) { value = ((value << 5) | B32.indexOf(ch)) & 0xffff; bits += 5; if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; } }
  return Uint8Array.from(out);
}
const checksum = async (bytes, kind) => base32Encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array([...new TextEncoder().encode(kind), ...bytes])))).slice(0, 4);

/** kind ('recovery' | 'names') is part of the checksum, so one code typed in the other's field is refused. */
export async function secretToCode(bytes, kind) {
  if (bytes.length !== SECRET_BYTES) throw new Error('CODE_INVALID');
  return (base32Encode(bytes) + await checksum(bytes, kind)).match(/.{4}/g).join('-');
}
const latinDigits = (s) => String(s ?? '').replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));
/** Only the digits of what was typed or pasted: authenticator apps copy their code as "123 456". */
export const onlyDigits = (s, max) => latinDigits(s).replace(/\D/g, '').slice(0, max);
/** What was typed, without spaces and dashes. Arabic digits are accepted. */
export const cleanCode = (code) => latinDigits(code).toUpperCase()
  // 0, 1 and 8 do not exist in the alphabet: they can only be a misread O, I/L or B
  .replace(/0/g, 'O').replace(/1/g, 'I').replace(/8/g, 'B').replace(/[^A-Z2-7]/g, '');
/** Checked on the phone before anything is sent, so that a slip of the pen does not use up one of the few attempts. */
export async function codeProblem(code, kind) {
  const clean = cleanCode(code), ok = (k) => codeToSecret(clean, k).then(() => true, () => false);
  if (clean.length !== 36) return { code: 'CODE_LENGTH', typed: clean.length };
  if (await ok(kind)) return null;
  return { code: await ok(kind === 'names' ? 'recovery' : 'names') ? 'CODE_OTHER' : 'CODE_TYPO' };
}
export async function codeToSecret(code, kind) {
  const clean = cleanCode(code);
  if (clean.length !== 36) throw new Error('CODE_INVALID');
  const bytes = base32Decode(clean.slice(0, 32));
  if (await checksum(bytes, kind) !== clean.slice(32)) throw new Error('CODE_INVALID');
  return bytes;
}
