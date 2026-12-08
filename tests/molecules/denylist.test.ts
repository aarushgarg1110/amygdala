import { describe, test } from 'vitest';

// E1b (#98): the denylist store, read side. Rows are #98's.
describe('denylist store', () => {
  test.skip('reads one digest per line from every *.hmac file, ignoring other files (7)', () =>
    undefined);
  test.skip('reads a missing or empty folder as no entries (5, 9)', () => undefined);
  test.skip.each(['63 characters', 'upper case', 'a SMILES'])(
    'refuses a malformed line, %s, naming its file and line but never its content (6)',
    () => undefined,
  );
  test.skip('keys a digest with the data folder key, so another key matches nothing (8)', () =>
    undefined);
});
