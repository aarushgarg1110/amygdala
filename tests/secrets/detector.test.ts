import { describe, test } from 'vitest';

// E6a (#133): the secret detector's encodings. Rows are #133's.
describe('secret detector', () => {
  test.todo('replaces a listed value and restores it exactly (1)');
  test.todo(
    'replaces the value URL-encoded, JSON-escaped, as hex in any case, and as base64 whole (2)',
  );
  test.todo(
    'replaces the base64 core of the value inside a longer base64 string, at every offset (3)',
  );
  test.todo('replaces the value inside a connection string (4)');
  test.todo('gives every encoding of one value the same start (1)');
});
