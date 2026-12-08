import { describe, test } from 'vitest';

// E1a (#97): the smiles detector. Rows are #97's.
describe('smiles detector', () => {
  test.skip.each([
    'bare',
    'a sentence',
    "a sentence's end",
    'parentheses',
    'CSV',
    'TSV',
    'JSON',
    'Python',
    'a Markdown table row',
    'key=value',
    'key:value',
    'a raw URL query',
    'backticks',
    'an HTML cell',
    'a Bash echo piped on',
    'a following comma',
    'two joined by a semicolon',
    'a salt',
    '/ stereo',
    'a JSON-escaped \\',
    'a %10 ring',
    'bracket stereo',
    'a * atom',
  ])('finds the structure, exactly, in %s (1)', () => undefined);
  test.skip('misses a percent-encoded structure, a documented limit (2)', () => undefined);
  test.skip.each(['CC', 'CO', 'CCO', 'OCCO', 'SCN', 'ClC', 'CCCCCCC'])(
    'treats %s as text (3)',
    () => undefined,
  );
  test.skip('treats octane as a structure (3)', () => undefined);
  test.skip('finds nothing in ordinary text, without calling RDKit (4)', () => undefined);
  test.skip('gives one placeholder per compound, and separate ones to stereo forms and salts (7)', () =>
    undefined);
  test.skip('replaces only listed structures in denylist mode, matching salts and other spellings (8)', () =>
    undefined);
  test.skip('matches a listed drug written as a salt whose counterion is larger (8)', () =>
    undefined);
  test.skip('passes an unkeyable structure in denylist mode and replaces it in all mode (9)', () =>
    undefined);
  test.skip('computes no InChI in all mode (13)', () => undefined);
  test.skip('finds 2,000 structures in a 2,000-row CSV and none in 1 MB of ordinary text (13)', () =>
    undefined);
  test.skip('makes the scrubber block a request when RDKit throws on it (11)', () => undefined);
});
