// #84: a client that hangs up before its reply must never take the proxy down. Rows are #84's.
import { describe, test } from 'vitest';

describe('a client that hangs up', () => {
  test.skip('before a forwarded reply: no exception, and the proxy serves the next request (1)', () =>
    undefined);
  test.skip('before a restored streaming reply: the same (2)', () => undefined);
  test.skip('before a restored JSON reply: the same (3)', () => undefined);
  test.skip('cuts a long streaming reply off at the upstream, never reading it to the end (4)', () =>
    undefined);
  test.skip('mid-reply, after the headers: no exception (5)', () => undefined);
});
