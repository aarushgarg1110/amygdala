import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import {
  PLACEHOLDER_PATTERN,
  placeholderFor,
  TOKEN_CHARS,
  VALUE_CHARS,
} from '../../src/engine/placeholder.ts';

// Synthetic key 0x00..0x1f. Every expected placeholder below was computed with Python's hmac and
// base64 modules, not by this code, so these tests also pin the algorithm: if a change ever alters
// placeholders, teammates' placeholders would stop matching, and these fail first.
const KEY = Uint8Array.from(Array(32).keys());
const OTHER_KEY = Uint8Array.from(Array(32).keys(), (index) => index + 1);
const DETECTOR = 'pattern:customer-id';

describe('placeholderFor', () => {
  test.each([
    ['CUST-0001', 'CUST_xio35mh75uup'],
    ['CUST-0002', 'CUST_p6ktffh2m34r'],
  ])('should match the independently computed value for %s', (value, expected) => {
    // Act
    const placeholder = placeholderFor(KEY, DETECTOR, 'CUST', value, value);

    // Assert
    expect(placeholder).toBe(expected);
  });

  test('should give a different placeholder for the same value under another detector', () => {
    expect(placeholderFor(KEY, 'pattern:other', 'CUST', 'CUST-0001', 'CUST-0001')).toBe(
      'CUST_dxckxgbtoiqy',
    );
  });

  test('should give a different placeholder for the same value under another key', () => {
    expect(placeholderFor(OTHER_KEY, DETECTOR, 'CUST', 'CUST-0001', 'CUST-0001')).toBe(
      'CUST_7cwwjoqh7ik7',
    );
  });

  test.each([0, 31])('should reject a key of %i bytes', (bytes) => {
    // Assemble
    const shortKey = new Uint8Array(bytes);

    // Act and Assert
    expect(() => placeholderFor(shortKey, DETECTOR, 'CUST', 'CUST-0001', 'CUST-0001')).toThrow(
      'HMAC key must be at least 32 bytes',
    );
  });

  test.each(['cust', 'C', 'CUST_', '', 'ELEVENCHARS', '1CUST'])(
    'should reject the prefix %j',
    (prefix) => {
      expect(() => placeholderFor(KEY, DETECTOR, prefix, 'CUST-0001', 'CUST-0001')).toThrow(
        'prefix must be 2-10 uppercase letters or digits, starting with a letter',
      );
    },
  );

  test.each(['CU', 'ABCDEFGHIJ', 'MOL2'])('should accept the prefix %j', (prefix) => {
    expect(placeholderFor(KEY, DETECTOR, prefix, 'CUST-0001', 'CUST-0001')).toMatch(
      PLACEHOLDER_PATTERN,
    );
  });
});

// E5 (#121): exact restore with a shared start. Rows are #121's.
describe('placeholder from the value and the spelling', () => {
  test('makes PREFIX_ plus 12 base32 characters (9)', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Z][A-Z0-9]{1,9}$/),
        fc.string({ minLength: 1 }),
        fc.string({ minLength: 1 }),
        (prefix, canonical, original) => {
          const placeholder = placeholderFor(KEY, DETECTOR, prefix, canonical, original);
          return (
            PLACEHOLDER_PATTERN.test(placeholder) &&
            placeholder.length === prefix.length + 1 + TOKEN_CHARS
          );
        },
      ),
    );
    expect(TOKEN_CHARS).toBe(12);
  });

  test('shares the first 7 characters between two spellings of one value, and not the last 5 (1, 3)', () => {
    // Act: computed with Python's hmac and base64, as above.
    const upper = placeholderFor(KEY, DETECTOR, 'CUST', 'CUST-0001', 'CUST-0001');
    const lower = placeholderFor(KEY, DETECTOR, 'CUST', 'CUST-0001', 'cust-0001');
    const start = (placeholder: string) => placeholder.slice(0, 'CUST_'.length + VALUE_CHARS);

    // Assert
    expect(lower).toBe('CUST_xio35mhgccfq');
    expect(start(lower)).toBe(start(upper));
    expect(lower.slice(-5)).not.toBe(upper.slice(-5));
    expect(VALUE_CHARS).toBe(7);
  });

  test('gives the same text the same placeholder every time, under one key (5)', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }),
        fc.string({ minLength: 1 }),
        (canonical, original) => {
          const first = placeholderFor(KEY, DETECTOR, 'CUST', canonical, original);
          return (
            first === placeholderFor(Uint8Array.from(KEY), DETECTOR, 'CUST', canonical, original)
          );
        },
      ),
    );
  });

  test.each([
    ['', 'CUST-0001', 'canonical value must not be empty'],
    ['CUST-0001', '', 'the text as written must not be empty'],
  ])('refuses an empty value or an empty text: %j, %j', (canonical, original, message) => {
    expect(() => placeholderFor(KEY, DETECTOR, 'CUST', canonical, original)).toThrow(message);
  });
});
