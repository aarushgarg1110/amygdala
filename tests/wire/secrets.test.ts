import { describe, test } from 'vitest';

// E6b (#134): the wire test's secret canary. Rows are #134's.
describe('wire test secret canary', () => {
  test.todo(
    'plans a random 24-character canary under a test prefix, typed, read, by Bash and in a basic-auth header (6)',
  );
  test.todo('removes the canary item afterwards, also when the run throws (6)');
  test.todo('leaves the canary out with --leave-out secret, so the run reports LEAK (6)');
});
