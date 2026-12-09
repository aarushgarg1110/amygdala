import { describe, test } from 'vitest';

// E6b (#134): secrets reloaded while the proxy runs. Rows are #134's.
describe('secrets reload', () => {
  test.todo('lists and reads the items again: a new one protected, a removed one let through (1)');
  test.todo('replaces a value sent before its item existed once reloaded (2)');
  test.todo(
    'refuses a reload that finds a short value or a denied item, keeping the secrets in use (3)',
  );
  test.todo('says amygdala is not running when no proxy answers (4)');
  test.todo('has an older proxy refuse the reload as an unknown operation (5)');
});
