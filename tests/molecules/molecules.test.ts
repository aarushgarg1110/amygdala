import { describe, test } from 'vitest';

// E1a (#97): the Molecules adapter over RDKit. Rows are #97's.
describe('Molecules adapter', () => {
  test.skip('gives the InChIKey first block PubChem publishes for public molecules (5)', () =>
    undefined);
  test.skip('keys salts, stereo forms and heteroatom tautomers alike, and carbon keto/enol pairs apart (6)', () =>
    undefined);
  test.skip('keys every fragment with enough heavy atoms, so a larger counterion cannot hide the drug (5, 8)', () =>
    undefined);
  test.skip('gives no key to a structure InChI cannot describe (9)', () => undefined);
  test.skip('computes no key unless asked (13)', () => undefined);
  test.skip('returns undefined for text RDKit cannot parse (3)', () => undefined);
  test.skip('counts heavy atoms without explicit hydrogens (3)', () => undefined);
  test.skip('throws a MoleculeError holding no part of the text when RDKit throws (11)', () =>
    undefined);
  test.skip('frees every object RDKit returns, even when it throws (12)', () => undefined);
  test.skip('turns RDKit logging off, so a failed parse prints nothing (12)', () => undefined);
});
