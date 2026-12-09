import { describe, test } from 'vitest';

// E3 (#110): the structure wire test's plan, work folder and dev config. Rows are #110's.
describe('structure wire test', () => {
  test.skip('plans seven listed compounds with distinct keys and an unlisted control (1)', () =>
    undefined);
  test.skip('keys the spelling and salt routes to their listed forms (1)', () => undefined);
  test.skip('searches every listed compound in its listed, planted and canonical spellings (1)', () =>
    undefined);
  test.skip('leaves one compound off the list when asked, and refuses an unknown route (7)', () =>
    undefined);
  test.skip('puts each structure only where its route reaches it, naming no compound (2)', () =>
    undefined);
  test.skip('adds the smiles entry and the list for a run, then restores the config byte for byte (3)', () =>
    undefined);
  test.skip('restores the config and removes the list when the run throws (3)', () => undefined);
  test.skip('refuses before any run when RDKit is missing, naming add-molecules (4)', () =>
    undefined);
});
