// B4 (#90): the audit log. Rows are the issue's.
import { describe, test } from 'vitest';

describe('the audit file', () => {
  test.skip('writes one JSON line per entry, owner-only (1)', () => undefined);
  test.skip('rotates past its size, shifting old files and dropping the oldest (7)', () =>
    undefined);
  test.skip('throws an AuditError naming the code when it cannot write (8)', () => undefined);
});

describe('the audit log through serve', () => {
  test.skip('writes a line for a tokenized, a forwarded and a blocked request (1)', () =>
    undefined);
  test.skip('never holds the value in any form the wire test searches (2)', () => undefined);
  test.skip('shows a placeholder for a value in a blocked path (3)', () => undefined);
  test.skip('counts images and documents (4)', () => undefined);
  test.skip('writes a start and a stop line (5)', () => undefined);
  test.skip('writes a tunneled line for a host it does not intercept (6)', () => undefined);
  test.skip('blocks the request and refuses the tunnel when it cannot write, then recovers (8)', () =>
    undefined);
  test.skip('refuses to start when its first line cannot be written (8)', () => undefined);
  test.skip('keeps per-request lines off stderr under the agent, and on it in a terminal (9)', () =>
    undefined);
});
