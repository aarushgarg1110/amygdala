// A7 (#88): a recorded reply carrying placeholders reaches Claude Code restored, however the
// network cuts it. Rows are the issue's.
import { describe, test } from 'vitest';

describe('replaying a recorded reply with placeholders', () => {
  test.skip('restores read-tool-reply whole to its original content (1)', () => undefined);
  test.skip('restores it the same when cut into two chunks at every byte position (2)', () =>
    undefined);
  test.skip('restores it the same at random cuts, one byte per chunk included (3)', () =>
    undefined);
  test.skip.each([
    'read-tool-prompt',
    'read-tool-reply',
    'read-tool-result',
    'text-reply',
    'thread-delta',
    'thread-first',
  ])(
    'restores a placeholder planted beside a multi-byte character in %s, at random cuts (4)',
    () => undefined,
  );
  test.skip('restores read-tool-reply through the real proxy, one byte per chunk (5)', () =>
    undefined);
});
