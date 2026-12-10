import { describe, expect, test } from 'vitest';
import { TokenMap } from '../../src/engine/token-map.ts';
import { restoreText, tokenizeText } from '../../src/engine/tokenize.ts';
import { createSecretDetector, secretForms } from '../../src/secrets/detector.ts';

const KEY = Uint8Array.from(Array(32).keys());
// Synthetic secrets; the first has an "&", so URL-encoding changes it.
const ONE = { name: 'amygdala-secret/db/one', value: 'Tr0ub4dor&3-horse' };
const TWO = { name: 'amygdala-secret/db/two', value: 'correct-horse-battery' };
// JSON escapes both the quote and the backslash, so its escaped form differs from the value.
const THREE = { name: 'amygdala-secret/api', value: 'say"hi\\there-42' };
// Its base64 holds "/" (Pz8/...), which some JSON writers escape as "\\/".
const SLASHY = { name: 'amygdala-secret/slashy', value: '????????' };
const detector = () =>
  createSecretDetector({
    name: 'passwords',
    prefix: 'SECRET',
    secrets: () => [ONE, TWO, THREE, SLASHY],
    revision: () => 0,
  });
const b64 = (text: string) => Buffer.from(text).toString('base64');

/** `text` tokenized, and the map that restores it. */
function tokenized(text: string) {
  const map = new TokenMap(KEY);
  return { out: tokenizeText(text, [detector()], map).text, map };
}

// E6a (#133): the secret detector's encodings. Rows are #133's.
describe('secret detector', () => {
  test('replaces a listed value and restores it exactly (1)', () => {
    // Act
    const text = `connection failed for password ${ONE.value}; retry with ${TWO.value}`;
    const { out, map } = tokenized(text);

    // Assert
    expect(out).not.toContain(ONE.value);
    expect(out).not.toContain(TWO.value);
    expect(out.match(/SECRET_[a-z2-7]{12}/g)).toHaveLength(2);
    expect(restoreText(out, map)).toBe(text);
  });

  test.each([
    ['URL-encoded', encodeURIComponent(ONE.value)],
    ['JSON-escaped', JSON.stringify(THREE.value).slice(1, -1)],
    ['hex', Buffer.from(ONE.value).toString('hex')],
    ['hex upper-cased', Buffer.from(ONE.value).toString('hex').toUpperCase()],
    ['base64', b64(ONE.value)],
    ['base64 unpadded', b64(ONE.value).replace(/=+$/, '')],
    ['base64url', Buffer.from(ONE.value).toString('base64url')],
    ['base64 with JSON-escaped slashes', b64(SLASHY.value).replaceAll('/', '\\/')],
  ])('replaces the value %s, as one span (2)', (label, form) => {
    expect(detector().find(`value: ${form} end`)).toHaveLength(1);
    const { out, map } = tokenized(`value: ${form} end`);
    expect(out).not.toContain(form);
    expect(restoreText(out, map)).toBe(`value: ${form} end`);
  });

  test.each(['', 'a:', 'ab:', 'abc:'])(
    'replaces the base64 core of the value after %j inside a longer base64 string (3)',
    (before) => {
      // Assemble: a basic-auth header puts the value 0, 1 or 2 bytes into a 3-byte group.
      const header = `Authorization: Basic ${b64(`${before}${ONE.value}`)}`;

      // Act
      const spans = detector().find(header);

      // Assert: one span, inside the base64 part, leaving at most 2 characters on either side.
      expect(spans).toHaveLength(1);
      const encodedLength = b64(`${before}${ONE.value}`).length;
      const covered = (spans[0]?.end ?? 0) - (spans[0]?.start ?? 0);
      expect(covered).toBeGreaterThanOrEqual(Math.floor((ONE.value.length * 4) / 3) - 1);
      expect(covered).toBeLessThanOrEqual(encodedLength);
    },
  );

  test('replaces the value inside a connection string (4)', () => {
    const text = `postgresql://reader:${TWO.value}@db.internal:5432/app`;
    const { out } = tokenized(text);
    expect(out).toMatch(/^postgresql:\/\/reader:SECRET_[a-z2-7]{12}@db\.internal:5432\/app$/);
  });

  test('gives every encoding of one value the same start (1)', () => {
    // Act
    const { out } = tokenized(`${ONE.value} ${b64(ONE.value)} ${encodeURIComponent(ONE.value)}`);

    // Assert
    const starts = new Set((out.match(/SECRET_[a-z2-7]{12}/g) ?? []).map((p) => p.slice(0, 14)));
    expect(out.match(/SECRET_[a-z2-7]{12}/g)).toHaveLength(3);
    expect(starts.size).toBe(1);
  });

  test('never returns overlapping spans when two secrets run into each other', () => {
    // Assemble: the end of one secret is the start of another.
    const overlapping = createSecretDetector({
      name: 'passwords',
      prefix: 'SECRET',
      secrets: () => [TWO, { name: 'amygdala-secret/other', value: 'horse-battery-staple' }],
      revision: () => 0,
    });

    // Act
    const spans = overlapping.find('x correct-horse-battery-staple y');

    // Assert: the earliest, longest claims its text; the other doesn't overlap it.
    expect(spans.map(({ start, end }) => [start, end])).toEqual([[2, 23]]);
  });

  test('lets the longer of two secrets that start together claim the text', () => {
    const nested = createSecretDetector({
      name: 'passwords',
      prefix: 'SECRET',
      secrets: () => [
        TWO,
        { name: 'amygdala-secret/longer', value: 'correct-horse-battery-staple' },
      ],
      revision: () => 0,
    });
    const spans = nested.find('x correct-horse-battery-staple y');
    expect(spans.map(({ start, end, canonical }) => [start, end, canonical])).toEqual([
      [2, 30, 'amygdala-secret/longer'],
    ]);
  });

  test('lists the longest forms first, each once', () => {
    const forms = secretForms(ONE.value);
    expect(new Set(forms).size).toBe(forms.length);
    expect(forms.map((form) => form.length)).toEqual(
      [...forms.map((form) => form.length)].sort((a, b) => b - a),
    );
  });
});
