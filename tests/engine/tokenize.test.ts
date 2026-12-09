import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import { buildDetectors, type DetectorConfig } from '../../src/engine/detector.ts';
import { placeholderFor } from '../../src/engine/placeholder.ts';
import { TokenMap } from '../../src/engine/token-map.ts';
import { restoreText, tokenizeText } from '../../src/engine/tokenize.ts';

const KEY = Uint8Array.from(Array(32).keys());
const CUSTOMER_ID: DetectorConfig = {
  kind: 'pattern',
  name: 'customer-id',
  prefix: 'CUST',
  pattern: String.raw`CUST-\d{4,}`,
};
const ACCOUNT: DetectorConfig = {
  kind: 'pattern',
  name: 'account',
  prefix: 'ACCT',
  pattern: String.raw`AC\d{8}`,
};
const SHORT_CUSTOMER: DetectorConfig = { ...CUSTOMER_ID, pattern: String.raw`CUST-\d{4}` };
// \b keeps it from matching digits inside a placeholder's base32 body.
const SEVEN_DIGITS: DetectorConfig = {
  kind: 'pattern',
  name: 'seven-digits',
  prefix: 'NUM',
  pattern: String.raw`\b\d{7}\b`,
};

/** Random text with customer IDs, account numbers and seven-digit runs mixed in. */
const MIXED_TEXT = fc
  .array(
    fc.oneof(
      fc.string(),
      fc.stringMatching(/^CUST-\d{4,6}$/),
      fc.stringMatching(/^AC\d{8}$/),
      fc.stringMatching(/^\d{7}$/),
    ),
  )
  .map((parts) => parts.join(' '));

describe('tokenizeText', () => {
  test('should replace every match with its placeholder and count hits', () => {
    // Assemble
    const map = new TokenMap(KEY);

    // Act
    const result = tokenizeText(
      'orders for CUST-0001 and CUST-0002.',
      buildDetectors([CUSTOMER_ID]),
      map,
    );

    // Assert: the placeholders are A1's independently computed values
    expect(result).toEqual({
      text: 'orders for CUST_xio35mh75uup and CUST_p6ktffh2m34r.',
      hits: { 'pattern:customer-id': 2 },
    });
  });

  test('should leave text without matches unchanged', () => {
    const text = 'nothing confidential here';
    expect(tokenizeText(text, buildDetectors([CUSTOMER_ID]), new TokenMap(KEY))).toEqual({
      text,
      hits: {},
    });
  });

  test('should merge partially overlapping spans so no claimed character is left', () => {
    // Assemble: CUST-\d{4} claims 0-9 and \b\d{7}\b claims 5-12 of the same text
    const map = new TokenMap(KEY);
    const detectors = buildDetectors([SHORT_CUSTOMER, SEVEN_DIGITS]);

    // Act
    const result = tokenizeText('CUST-0001234', detectors, map);

    // Assert: one placeholder for all 12 characters, under the earliest detector; both matched
    expect(result.text).toBe(
      placeholderFor(KEY, 'pattern:customer-id', 'CUST', 'CUST-0001234', 'CUST-0001234'),
    );
    expect(result.text).not.toContain('234');
    expect(result.hits).toEqual({ 'pattern:customer-id': 1, 'pattern:seven-digits': 1 });
    expect(restoreText(result.text, map)).toBe('CUST-0001234');
  });

  test("should count a detector whose match was merged into another's placeholder", () => {
    // Assemble: the seven digits sit inside the customer ID, then once more on their own
    const detectors = buildDetectors([CUSTOMER_ID, SEVEN_DIGITS]);
    const text = 'CUST-0001234 and 7654321';

    // Act
    const result = tokenizeText(text, detectors, new TokenMap(KEY));

    // Assert: the text has two placeholders, and each detector's every match is counted
    expect(result.text).toBe(
      `${placeholderFor(KEY, 'pattern:customer-id', 'CUST', 'CUST-0001234', 'CUST-0001234')} and ` +
        placeholderFor(KEY, 'pattern:seven-digits', 'NUM', '7654321', '7654321'),
    );
    expect(result.hits).toEqual({ 'pattern:customer-id': 1, 'pattern:seven-digits': 2 });
  });

  test('should keep only the outer span when one span contains another', () => {
    // Assemble: \d{4} finds 0001 inside CUST-0001234
    const map = new TokenMap(KEY);
    const inner: DetectorConfig = {
      ...SEVEN_DIGITS,
      name: 'four-digits',
      pattern: String.raw`\d{4}`,
    };

    // Act
    const result = tokenizeText('CUST-0001234', buildDetectors([CUSTOMER_ID, inner]), map);

    // Assert: the outer span keeps its own canonical form; the inner match is still counted
    expect(result.text).toBe(
      placeholderFor(KEY, 'pattern:customer-id', 'CUST', 'CUST-0001234', 'CUST-0001234'),
    );
    expect(result.hits).toEqual({ 'pattern:customer-id': 1, 'pattern:four-digits': 1 });
  });

  test('should prefer the longer span when two spans start together', () => {
    // Assemble: both start at 0; the shorter detector comes first in the config
    const map = new TokenMap(KEY);
    const short: DetectorConfig = { ...SHORT_CUSTOMER, name: 'short-customer', prefix: 'SCUST' };

    // Act
    const result = tokenizeText('CUST-0001234', buildDetectors([short, CUSTOMER_ID]), map);

    // Assert: the longer span wins, with its own detector and canonical form; both are counted
    expect(result.text).toBe(
      placeholderFor(KEY, 'pattern:customer-id', 'CUST', 'CUST-0001234', 'CUST-0001234'),
    );
    expect(result.hits).toEqual({ 'pattern:customer-id': 1, 'pattern:short-customer': 1 });
  });

  test.each([
    [['first', 'second'], 'AAA'],
    [['second', 'first'], 'BBB'],
  ])('should break an exact tie by config order: %j', (order, prefix) => {
    // Assemble: two detectors that claim exactly the same span
    const configs: Record<string, DetectorConfig> = {
      first: { ...CUSTOMER_ID, name: 'first', prefix: 'AAA' },
      second: { ...CUSTOMER_ID, name: 'second', prefix: 'BBB' },
    };
    const detectors = buildDetectors(order.map((name) => configs[name] ?? CUSTOMER_ID));

    // Act
    const { text } = tokenizeText('CUST-0001', detectors, new TokenMap(KEY));

    // Assert
    expect(text.startsWith(`${prefix}_`)).toBe(true);
  });

  test('should give touching spans separate placeholders', () => {
    expect(
      tokenizeText('CUST-0001CUST-0002', buildDetectors([SHORT_CUSTOMER]), new TokenMap(KEY)).text,
    ).toBe('CUST_xio35mh75uupCUST_p6ktffh2m34r');
  });

  test('should count hits per detector', () => {
    const result = tokenizeText(
      'CUST-0001 paid from AC12345678',
      buildDetectors([CUSTOMER_ID, ACCOUNT]),
      new TokenMap(KEY),
    );
    expect(result.hits).toEqual({ 'pattern:customer-id': 1, 'pattern:account': 1 });
  });

  test('should leave no value any detector can find (property)', () => {
    const detectors = buildDetectors([CUSTOMER_ID, ACCOUNT, SEVEN_DIGITS]);
    fc.assert(
      fc.property(MIXED_TEXT, (text) => {
        const { text: tokenized } = tokenizeText(text, detectors, new TokenMap(KEY));
        return detectors.every((detector) => detector.find(tokenized).length === 0);
      }),
    );
  });

  test('should tokenize the same text the same way every time (property)', () => {
    const detectors = buildDetectors([CUSTOMER_ID, ACCOUNT, SEVEN_DIGITS]);
    fc.assert(
      fc.property(
        MIXED_TEXT,
        (text) =>
          tokenizeText(text, detectors, new TokenMap(KEY)).text ===
          tokenizeText(text, detectors, new TokenMap(KEY)).text,
      ),
    );
  });
});

describe('restoreText', () => {
  test('should leave a placeholder it never issued as it is', () => {
    expect(restoreText('see CUST_aaaaaaaaaaaa', new TokenMap(KEY))).toBe('see CUST_aaaaaaaaaaaa');
  });

  test('should restore a placeholder that follows other capitals', () => {
    // Assemble: the pattern matches inside IDCUST-0001, so the placeholder follows "ID"
    const map = new TokenMap(KEY);
    const { text } = tokenizeText('IDCUST-0001', buildDetectors([CUSTOMER_ID]), map);

    // Act and Assert
    expect(text).toBe('IDCUST_xio35mh75uup');
    expect(restoreText(text, map)).toBe('IDCUST-0001');
  });

  test('should give back the original text after tokenizing (property)', () => {
    const detectors = buildDetectors([CUSTOMER_ID, ACCOUNT, SEVEN_DIGITS]);
    fc.assert(
      fc.property(MIXED_TEXT, (text) => {
        const map = new TokenMap(KEY);
        return restoreText(tokenizeText(text, detectors, map).text, map) === text;
      }),
    );
  });
});

// E5 (#121): exact restore with a shared start. Rows are #121's.
describe('tokenizing spellings', () => {
  const IGNORE_CASE = buildDetectors([{ ...CUSTOMER_ID, ignoreCase: true }]);
  const READ = 'file.csv line 3: ';

  test("gives an Edit quoting the second spelling's placeholder that spelling back (2)", () => {
    // Assemble: the first spelling seen earlier, then a Read result holding the second.
    const map = new TokenMap(KEY);
    tokenizeText('earlier: CUST-0001', IGNORE_CASE, map);
    const read = tokenizeText(`${READ}cust-0001`, IGNORE_CASE, map).text;
    const edit = JSON.stringify({ old_string: read.slice(READ.length), new_string: 'x' });

    // Act
    const restored = restoreText(edit, map);

    // Assert: the old map gave back CUST-0001, which isn't in the file.
    expect(JSON.parse(restored)).toEqual({ old_string: 'cust-0001', new_string: 'x' });
  });

  test('gives CUST-0001 and cust-0001 a shared start under ignore_case, each restored as written (3)', () => {
    // Assemble
    const map = new TokenMap(KEY);

    // Act
    const { text } = tokenizeText('CUST-0001 and cust-0001', IGNORE_CASE, map);

    // Assert
    expect(text).toBe('CUST_xio35mh75uup and CUST_xio35mhgccfq');
    expect(restoreText(text, map)).toBe('CUST-0001 and cust-0001');
  });

  test('restores any mix of letter cases exactly under ignore_case (3, property)', () => {
    // Several letter cases of one ID in one text: the old map gave them all the first case back.
    fc.assert(
      fc.property(
        fc.stringMatching(/^\d{4,6}$/),
        fc.array(fc.stringMatching(/^[Cc][Uu][Ss][Tt]$/), { minLength: 2, maxLength: 6 }),
        (digits, cases) => {
          const map = new TokenMap(KEY);
          const text = cases.map((letters) => `${letters}-${digits}`).join(' ');
          return restoreText(tokenizeText(text, IGNORE_CASE, map).text, map) === text;
        },
      ),
    );
  });

  test('gives an ID pattern without ignore_case one 12-character placeholder per value (4)', () => {
    // Act
    const { text } = tokenizeText(
      'CUST-0001, CUST-0001',
      buildDetectors([CUSTOMER_ID]),
      new TokenMap(KEY),
    );

    // Assert
    expect(text).toBe('CUST_xio35mh75uup, CUST_xio35mh75uup');
  });

  test("keys two detectors' overlapping matches on the merged text (8)", () => {
    // Assemble: cust-0001 (CUST-\d{4}, ignore_case) and 0001234 (seven digits) overlap partly, so
    // the claim grows to cust-0001234 and keys on that text, not on the ID's upper-cased value.
    const merged = 'cust-0001234';
    const detectors = buildDetectors([
      { ...SHORT_CUSTOMER, ignoreCase: true },
      { ...SEVEN_DIGITS, pattern: String.raw`\d{7}` },
    ]);
    const map = new TokenMap(KEY);

    // Act
    const { text } = tokenizeText(merged, detectors, map);

    // Assert
    expect(text).toBe(placeholderFor(KEY, 'pattern:customer-id', 'CUST', merged, merged));
    expect(restoreText(text, map)).toBe(merged);
  });

  test('leaves a shortened placeholder as written', () => {
    // Assemble
    const map = new TokenMap(KEY);
    const { text } = tokenizeText('CUST-0001', IGNORE_CASE, map);

    // Act and assert: Claude wrote only the shared start in prose.
    expect(restoreText(`see ${text.slice(0, -5)}...`, map)).toBe(`see ${text.slice(0, -5)}...`);
  });
});
