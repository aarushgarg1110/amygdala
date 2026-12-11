import { describe, test } from 'vitest';

describe('InChIKey detector', () => {
  test.skip('should protect listed InChIKeys across plain, CSV, JSON, backticks, and Markdown stars with zero RDKit calls');
  test.skip('should leave unlisted InChIKeys untouched in denylist mode and protect all in all mode');
  test.skip('should ignore ordinary text and malformed hyphenated tokens');
  test.skip('should respect denylist revision reloads');
});

describe('InChI detector', () => {
  test.skip('should protect listed InChI strings across plain, Markdown stars, parentheses, and trailing punctuation');
  test.skip('should leave unlisted InChI strings untouched in denylist mode and protect valid ones in all mode');
  test.skip('should ignore invalid InChI-like prose and throw MoleculeError when exceeding MAX_CANDIDATE_CHARS');
  test.skip('should round-trip SMILES, InChIKey, and InChI together with distinct prefixes via prepareSmiles');
});
