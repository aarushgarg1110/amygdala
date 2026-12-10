import { describe, expect, test } from 'vitest';
import type { Run } from '../src/process.ts';
import { touchIdAvailable, TouchIdError, touchIdOps, unwrapKey, wrapKey } from '../src/touchid.ts';

const KEY = 'ab'.repeat(32);
// Any file that exists stands in for a built helper; the fake Run answers for it.
const BUILT = import.meta.filename;
const MISSING = '/nonexistent/amygdala-touchid';

/** A stand-in for the helper that records each call and answers with `status`. */
function helper(status: number | null, stdout = '', stderr = '') {
  const calls: { command: string; args: readonly string[]; input: string | undefined }[] = [];
  const run: Run = (command, args, input) => {
    calls.push({ command, args, input });
    return { status, stdout, stderr };
  };
  return { calls, run };
}

describe('touchIdAvailable', () => {
  test('should report the helper as not built without running anything', () => {
    // Arrange
    const { calls, run } = helper(0);

    // Act
    const result = touchIdAvailable(MISSING, run);

    // Assert
    expect(result).toEqual({ ok: false, reason: 'not built: npm run add-touchid' });
    expect(calls).toEqual([]);
  });

  test("should pass on the helper's answer: available, or its one-line reason", () => {
    // Arrange
    const yes = helper(0, 'available\n');
    const no = helper(2, '', 'this Mac has no Secure Enclave\nmore detail\n');
    const silent = helper(7);

    // Act
    const available = touchIdAvailable(BUILT, yes.run);
    const unavailable = touchIdAvailable(BUILT, no.run);
    const unexplained = touchIdAvailable(BUILT, silent.run);

    // Assert
    expect(available).toEqual({ ok: true });
    expect(unavailable).toEqual({ ok: false, reason: 'this Mac has no Secure Enclave' });
    expect(unexplained).toEqual({ ok: false, reason: 'exit 7' });
    expect(yes.calls).toEqual([{ command: BUILT, args: ['available'], input: undefined }]);
  });
});

describe('wrapKey', () => {
  test('should pass the key on stdin, never in the arguments', () => {
    // Arrange
    const { calls, run } = helper(0);

    // Act
    wrapKey('/data/key.touchid', KEY, BUILT, run);

    // Assert
    expect(calls).toEqual([{ command: BUILT, args: ['wrap', '/data/key.touchid'], input: KEY }]);
    expect(calls[0]?.args.join(' ')).not.toContain(KEY);
  });

  test('should refuse to overwrite and name any other failure by its exit code', () => {
    // Arrange
    const exists = helper(4, '', '/data/key.touchid already exists: not overwritten\n');
    const refused = helper(2, '', 'the Secure Enclave refused to make a key: no\n');

    // Act and Assert
    expect(() => {
      wrapKey('/data/key.touchid', KEY, BUILT, exists.run);
    }).toThrow(new TouchIdError('/data/key.touchid already exists: not overwritten'));
    expect(() => {
      wrapKey('/data/key.touchid', KEY, BUILT, refused.run);
    }).toThrow(
      new TouchIdError(
        'the Touch ID helper could not wrap the key (exit 2): the Secure Enclave refused to make a key: no',
      ),
    );
    expect(() => {
      wrapKey('/data/key.touchid', KEY, MISSING, exists.run);
    }).toThrow('not built: npm run add-touchid');
  });

  test.each([
    ['too short', 'ab'.repeat(31)],
    ['upper case', 'AB'.repeat(32)],
    ['not hex', 'zz'.repeat(32)],
    ['a trailing newline', `${KEY}\n`],
  ])(
    'should refuse a key that is not 64 lower-case hex before running anything (%s)',
    (label, bad) => {
      // Arrange
      const { calls, run } = helper(0);

      // Act and Assert
      expect(() => {
        wrapKey('/data/key.touchid', bad, BUILT, run);
      }).toThrow('the key to wrap is not 64 lower-case hex characters');
      expect(calls).toEqual([]);
    },
  );
});

describe('unwrapKey', () => {
  test('should return the key the helper prints, with the file and reason as arguments', () => {
    // Arrange
    const { calls, run } = helper(0, `${KEY}\n`);

    // Act
    const result = unwrapKey('/data/key.touchid', 'unlock "it" now', BUILT, run);

    // Assert: the reason is one argument, quotes and all, since nothing goes through a shell
    expect(result).toEqual({ kind: 'key', hex: KEY });
    expect(calls).toEqual([
      {
        command: BUILT,
        args: ['unwrap', '/data/key.touchid', 'unlock "it" now'],
        input: undefined,
      },
    ]);
  });

  test.each([
    ['short', 'ab'.repeat(31)],
    ['upper case', 'AB'.repeat(32)],
    ['two lines', `${KEY}\n${KEY}`],
    ['empty', ''],
  ])('should call a malformed key unusable rather than return it (%s)', (label, stdout) => {
    // Act
    const result = unwrapKey('/data/key.touchid', '', BUILT, helper(0, stdout).run);

    // Assert
    expect(result).toEqual({ kind: 'unusable', why: 'the helper returned a malformed key' });
  });

  test('should report a canceled prompt', () => {
    // Act and Assert
    expect(unwrapKey('/f', '', BUILT, helper(128).run)).toEqual({ kind: 'canceled' });
  });

  test("should report an unusable key file with the helper's reason", () => {
    // Arrange
    const damaged = helper(3, '', '/f is damaged: its enclave key fails its checksum\n');

    // Act and Assert
    expect(unwrapKey('/f', '', BUILT, damaged.run)).toEqual({
      kind: 'unusable',
      why: '/f is damaged: its enclave key fails its checksum',
    });
    expect(unwrapKey('/f', '', BUILT, helper(3).run)).toEqual({
      kind: 'unusable',
      why: 'the key file is unusable',
    });
    expect(unwrapKey('/f', '', MISSING, damaged.run)).toEqual({
      kind: 'unusable',
      why: 'not built: npm run add-touchid',
    });
  });

  test('should call a helper killed by a signal unusable', () => {
    // Act and Assert: spawnSync reports no status when a signal ended the process
    expect(unwrapKey('/f', '', BUILT, helper(null).run)).toEqual({
      kind: 'unusable',
      why: 'helper crashed',
    });
  });

  test('should report that there is no screen to prompt on', () => {
    // Act and Assert
    expect(unwrapKey('/f', '', BUILT, helper(5).run)).toEqual({ kind: 'no-ui' });
  });

  test.each([1, 2, 7])('should throw on any other exit, naming the code (%i)', (status) => {
    // Act and Assert
    expect(() => unwrapKey('/f', '', BUILT, helper(status, '', 'what went wrong\n').run)).toThrow(
      new TouchIdError(`the Touch ID helper failed (exit ${String(status)}): what went wrong`),
    );
  });

  test("should never put the helper's stdout in an error", () => {
    // Arrange: a helper that printed the key and then failed
    const leaky = helper(1, `${KEY}\n`, 'oops\n');
    const leakyWrap = helper(1, `${KEY}\n`, 'oops\n');

    // Act
    const unwrapError = (() => {
      try {
        unwrapKey('/f', '', BUILT, leaky.run);
      } catch (error) {
        return error as Error;
      }
      return undefined;
    })();
    const wrapError = (() => {
      try {
        wrapKey('/f', 'cd'.repeat(32), BUILT, leakyWrap.run);
      } catch (error) {
        return error as Error;
      }
      return undefined;
    })();

    // Assert
    expect(unwrapError?.message).not.toContain(KEY);
    expect(wrapError?.message).not.toContain(KEY);
    expect(wrapError?.message).not.toContain('cd'.repeat(32));
  });
});

describe('touchIdOps', () => {
  test('passes each call to the helper', () => {
    // Arrange
    const { calls, run } = helper(0, `${KEY}\n`);
    const ops = touchIdOps(BUILT, run);

    // Act
    const available = ops.available();
    ops.wrap('/data/key.touchid', KEY);
    const unwrapped = ops.unwrap('/data/key.touchid', 'why');

    // Assert
    expect(available).toEqual({ ok: true });
    expect(unwrapped).toEqual({ kind: 'key', hex: KEY });
    expect(calls.map((call) => call.args)).toEqual([
      ['available'],
      ['wrap', '/data/key.touchid'],
      ['unwrap', '/data/key.touchid', 'why'],
    ]);
  });
});
