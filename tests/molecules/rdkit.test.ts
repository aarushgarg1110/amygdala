import { describe, test } from 'vitest';

// E1a (#97): RDKit's own install folder and its loader. Rows are #97's.
describe('RDKit install and loader', () => {
  test.skip('loads RDKit from the molecules folder (14)', () => undefined);
  test.skip('throws MoleculesMissingError when the molecules folder has no RDKit (14)', () =>
    undefined);
  test.skip('pins exactly @rdkit/rdkit 2026.9.3 in its own lockfile and keeps it out of the root install (14)', () =>
    undefined);
  test.skip('blocks install scripts in add-molecules (14)', () => undefined);
});
