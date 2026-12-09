import { createHmac } from 'node:crypto';

/** Base32 characters after the prefix: 12 characters carry 60 bits (#121). */
export const TOKEN_CHARS = 12;
/**
 * The first characters, from the value alone, so every spelling of one value shares them (35 bits:
 * two values share them by chance about 1 in 69,000 with 1,000 values in a conversation).
 */
export const VALUE_CHARS = 7;
/** The rest, from the value and the text as written, so each spelling restores exactly (25 bits). */
const SPELLING_CHARS = TOKEN_CHARS - VALUE_CHARS;
/** The shortest HMAC key accepted, in bytes. */
export const MIN_KEY_BYTES = 32;
/** The longest prefix a placeholder can have, as PLACEHOLDER_PATTERN allows. */
export const MAX_PREFIX = 10;
/** What every placeholder looks like; the restorer relies on this shape. */
export const PLACEHOLDER_PATTERN = new RegExp(
  `^[A-Z][A-Z0-9]{1,9}_[a-z2-7]{${String(TOKEN_CHARS)}}$`,
);

const PREFIX_PATTERN = /^[A-Z][A-Z0-9]{1,9}$/;
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const BITS_PER_CHAR = 5;

/**
 * RFC 4648 base32, lowercase, full 5-bit groups only: trailing bits that don't fill a character are
 * dropped, which is all a placeholder needs.
 */
function base32(bytes: Uint8Array): string {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    // At most 4 leftover bits plus 8 new ones are ever needed, so 12 bits are kept.
    buffer = ((buffer << 8) | byte) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32.charAt((buffer >>> bits) & 31);
    }
  }
  return out;
}

/** Throws unless `prefix` is 2-10 uppercase letters or digits, starting with a letter. */
export function assertPrefix(prefix: string): void {
  if (!PREFIX_PATTERN.test(prefix)) {
    throw new Error('prefix must be 2-10 uppercase letters or digits, starting with a letter');
  }
}

/** The first `chars` base32 characters of HMAC-SHA256(key, text). */
function hmacChars(key: Uint8Array, text: string, chars: number): string {
  const digest = createHmac('sha256', key).update(text).digest();
  return base32(digest.subarray(0, Math.ceil((chars * BITS_PER_CHAR) / 8))).slice(0, chars);
}

/**
 * The placeholder for `original`, a spelling of the value `canonical` (#121): PREFIX_, then
 * VALUE_CHARS base32 characters of an HMAC of the value, then the rest from an HMAC of the value and
 * the spelling. Spellings of one value share a start yet each has its own placeholder, so each
 * restores exactly as written. Keyed, so holding a placeholder doesn't let anyone test a guess; the
 * detector name keeps two detectors from ever sharing a placeholder.
 */
export function placeholderFor(
  key: Uint8Array,
  detector: string,
  prefix: string,
  canonical: string,
  original: string,
): string {
  if (key.length < MIN_KEY_BYTES) {
    throw new Error(`HMAC key must be at least ${String(MIN_KEY_BYTES)} bytes`);
  }
  assertPrefix(prefix);
  if (canonical === '') throw new Error('canonical value must not be empty');
  if (original === '') throw new Error('the text as written must not be empty');
  const value = hmacChars(key, `value\0${detector}\0${canonical}`, VALUE_CHARS);
  const spelling = hmacChars(
    key,
    `spelling\0${detector}\0${canonical}\0${original}`,
    SPELLING_CHARS,
  );
  return `${prefix}_${value}${spelling}`;
}
