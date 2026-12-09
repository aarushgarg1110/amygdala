import { describe, test } from 'vitest';

// E6a (#133): secrets read when the proxy starts. Rows are #133's.
describe('secrets at proxy start', () => {
  test.todo('replaces a listed secret on the way out and restores it in the reply (1)');
  test.todo('never reads an item outside the prefix (5)');
  test.todo('refuses to start for a value under 8 characters, naming the item only (6)');
  test.todo('refuses to start when an item read is denied, naming the item (7)');
  test.todo('refuses to start with no items under the prefix (8)');
  test.todo('shows the number of secrets in status and only counts in the audit log (11)');
});
