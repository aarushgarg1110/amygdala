import { describe, test } from 'vitest';

// E2b (#106): the running proxy hashes and reloads the denylist. Rows are #106's.
describe('denylist changes through the running proxy', () => {
  test.skip('adds a list with no key read, replacing the new compound on the next request (1)', () =>
    undefined);
  test.skip('adds a list by reading the key once when the proxy is stopped (2)', () => undefined);
  test.skip("removes a list at once, keeping the other lists' compounds (3)", () => undefined);
  test.skip('keeps the old list when the write fails, and says why (4)', () => undefined);
  test.skip('answers with counts only, never a block or a digest (5)', () => undefined);
  test.skip('refreshes from a pipe twice with no dialog, the second changing nothing (6)', () =>
    undefined);
  test.skip.each([
    'a request over MAX_CONTROL_BYTES',
    'text that is not JSON',
    'an unknown op',
    'a block that is not one',
  ])('refuses %s (5)', () => undefined);
  test.skip('says to restart a running proxy that has no smiles detector (1)', () => undefined);
  test.skip('still answers a status request (5)', () => undefined);
});
