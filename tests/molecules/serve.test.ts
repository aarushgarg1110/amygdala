import { describe, test } from 'vitest';

// E1b (#98): serve with a smiles detector. Rows are #98's.
describe('serve with a smiles detector', () => {
  test.skip('never loads RDKit without a smiles detector (2)', () => undefined);
  test.skip('refuses to start without RDKit, naming add-molecules, before reading the key (3)', () =>
    undefined);
  test.skip('refuses to start when RDKit fails to load, with its code (4)', () => undefined);
  test.skip.each(['missing', 'empty'])(
    'refuses denylist mode when the denylist folder is %s (5)',
    () => undefined,
  );
  test.skip('tokenizes a listed structure in any spelling or salt and forwards an unlisted one (7)', () =>
    undefined);
  test.skip('starts in all mode without a denylist (9)', () => undefined);
  test.skip('shows the mode and the denylist size in status (10)', () => undefined);
  test.skip('makes start refuse in the terminal when RDKit or the denylist would (3, 5)', () =>
    undefined);
});
