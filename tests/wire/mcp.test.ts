// D2b (#81): the wire test's MCP server. Row numbers are #81's.
import { describe, test } from 'vitest';

describe('the MCP server (6)', () => {
  test.skip("answers initialize with the client's protocol version and a tools capability", () =>
    undefined);
  test.skip('lists one tool, lookup', () => undefined);
  test.skip('returns the ID hashed from its seed on tools/call', () => undefined);
  test.skip('answers an unknown method with an error, and ignores notifications and bad JSON', () =>
    undefined);
  test.skip('answers over stdio as its own process', () => undefined);
  test.skip('imports nothing but node: modules', () => undefined);
});
