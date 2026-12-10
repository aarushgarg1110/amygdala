import { describe, test } from 'vitest';

describe('default intercept hosts and help (#150)', () => {
  test.todo('intercepts downloads.claude.ai by default and writes it into a new config (D1)');
  test.todo('leaves an existing config that lists its own hosts unchanged (D3)');
  test.todo('no longer calls itself pre-alpha in --help (D4)');
});
