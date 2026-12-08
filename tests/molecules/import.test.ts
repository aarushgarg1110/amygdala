import { describe, test } from 'vitest';

// E2a (#105): denylist add, list and remove. Rows are #105's.
describe('denylist add, list and remove', () => {
  test.skip('lists every form of a compound under one key from a .smi file (1)', () => undefined);
  test.skip.each([
    'CSV with an auto-detected column and a quoted comma',
    'TSV',
    'SDF with a data field',
    'stdin with --format',
  ])('gives the same keys from %s (2)', () => undefined);
  test.skip('splits SDF records on the $$$$ line only, so an empty title line survives (2)', () =>
    undefined);
  test.skip('refuses a CSV without a smiles column, or with two, until --column names one (3)', () =>
    undefined);
  test.skip('skips a counterion beside the drug but keeps it on its own (4)', () => undefined);
  test.skip('refuses rows it cannot protect, naming their lines but never their content (5)', () =>
    undefined);
  test.skip('imports the other rows with --skip-bad and still reports the refused ones (5)', () =>
    undefined);
  test.skip.each(['an empty input', 'only bad rows'])(
    'leaves an existing list unchanged on %s (6)',
    () => undefined,
  );
  test.skip('replaces a list on re-import and reports what changed (7)', () => undefined);
  test.skip('keeps a compound another list still holds when one list is removed (8)', () =>
    undefined);
  test.skip.each([
    '--name ../x',
    'remove of an unknown name',
    'no smiles detector',
    'RDKit missing',
  ])('refuses %s with its reason (10)', () => undefined);
  test.skip('stores only hashes, in a private file and folder (11)', () => undefined);
});
