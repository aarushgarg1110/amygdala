// The built helper itself (`npm run add-touchid`; CI builds it). The first block needs no Secure
// Enclave, so it runs on CI's virtual Macs; the second needs a finger and runs only by hand.
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { TOUCHID_HELPER } from '../src/touchid.ts';

const KEY = 'ab'.repeat(32);
const LIVE_TIMEOUT_MS = 60_000;
const WORK = mkdtempSync(join(tmpdir(), 'amygdala-touchid-'));
let next = 0;

afterAll(() => {
  rmSync(WORK, { recursive: true, force: true });
});

/** A fresh empty folder for one test, so leftover files show. */
function folder(): string {
  const dir = join(WORK, String(next++));
  mkdirSync(dir);
  return dir;
}

function helper(args: readonly string[], input?: string) {
  const result = spawnSync(TOUCHID_HELPER, args, { input, encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** A version 1 key file whose fields can be overridden or left out. */
function keyFile(fields: Record<string, unknown>): string {
  return JSON.stringify({
    version: 1,
    enclave: Buffer.from('not an enclave key').toString('base64'),
    enclaveSha256: '0'.repeat(64),
    sender: Buffer.alloc(64, 1).toString('base64'),
    sealed: Buffer.alloc(60, 2).toString('base64'),
    ...fields,
  });
}

describe.runIf(existsSync(TOUCHID_HELPER))('amygdala-touchid', () => {
  test('should say whether this Mac can use the Secure Enclave, in one line', () => {
    // Act
    const result = helper(['available']);

    // Assert: CI's virtual Macs may have no enclave; either answer is one line
    if (result.status === 0) {
      expect(result.stdout).toBe('available\n');
    } else {
      expect(result.status).toBe(2);
      expect(result.stderr.trimEnd().split('\n')).toHaveLength(1);
    }
  });

  test.each([
    ['63 characters', 'a'.repeat(63), 'not 64 lower-case hex characters'],
    ['upper case', 'A'.repeat(64), 'not 64 lower-case hex characters'],
    ['abc', 'abc', 'not 64 lower-case hex characters'],
    ['two newlines', `${KEY}\n\n`, 'not 64 lower-case hex characters'],
    ['over 1 KiB', 'a'.repeat(2000), 'longer than 1024 bytes'],
  ])(
    'should refuse a key that is not 64 lower-case hex and create nothing (%s)',
    (label, input, reason) => {
      // Arrange
      const dir = folder();
      const file = join(dir, 'key.touchid');

      // Act
      const result = helper(['wrap', file], input);

      // Assert
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(reason);
      expect(result.stderr).not.toContain(input);
      expect(readdirSync(dir)).toEqual([]);
    },
  );

  test('should never overwrite a key file', () => {
    // Arrange
    const file = join(folder(), 'key.touchid');
    writeFileSync(file, 'kept');

    // Act
    const result = helper(['wrap', file], KEY);
    const keyless = helper(['wrap', file], '');

    // Assert: checked before the key is read or an enclave key is made
    expect(result.status).toBe(4);
    expect(keyless.status).toBe(4);
    expect(readFileSync(file, 'utf8')).toBe('kept');
  });

  test.each([
    ['not JSON', 'not json'],
    ['version 2', keyFile({ version: 2 })],
    ['no sealed field', keyFile({ sealed: undefined })],
    ['a field of the wrong type', keyFile({ sender: 7 })],
    ['a field that is not base64', keyFile({ sender: 'not base64!' })],
  ])(
    'should call a key file that is not version 1 JSON with every field unusable, without a prompt (%s)',
    (label, content) => {
      // Arrange
      const file = join(folder(), 'key.touchid');
      writeFileSync(file, content);

      // Act
      const result = helper(['unwrap', file, 'test']);

      // Assert: refused at the format check, not later at the checksum
      expect(result.status).toBe(3);
      expect(result.stderr).toContain('is not a version 1 key file');
      expect(result.stdout).toBe('');
    },
  );

  test('should call a damaged enclave blob unusable before CryptoKit reads it', () => {
    // Arrange: a blob CryptoKit would trap on, with a checksum that doesn't match it
    const file = join(folder(), 'key.touchid');
    writeFileSync(file, keyFile({}));

    // Act
    const result = helper(['unwrap', file, 'test']);

    // Assert: a status, not a crash
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('damaged');
  });

  test('should refuse an unwrap with no file', () => {
    // Act and Assert
    expect(helper(['unwrap']).status).toBe(1);
    expect(helper([]).status).toBe(1);
  });
});

describe.runIf(existsSync(TOUCHID_HELPER) && process.env.AMYGDALA_TOUCHID_LIVE === '1')(
  'amygdala-touchid with Touch ID (AMYGDALA_TOUCHID_LIVE=1, by hand)',
  () => {
    const file = join(WORK, 'live.touchid');

    test(
      'should return the wrapped key after a Touch ID approval',
      () => {
        // Act: approve the prompt
        const wrapped = helper(['wrap', file], `${KEY}\n`);
        const unwrapped = helper(['unwrap', file, '']);

        // Assert
        expect(wrapped.status).toBe(0);
        expect(statSync(file).mode & 0o777).toBe(0o600);
        expect(readFileSync(file, 'utf8')).not.toContain(KEY);
        expect(unwrapped).toEqual({ status: 0, stdout: `${KEY}\n`, stderr: '' });
      },
      LIVE_TIMEOUT_MS,
    );

    test(
      'should exit 128 when the prompt is canceled',
      () => {
        // Act: press Cancel
        const result = helper(['unwrap', file, 'press Cancel (amygdala test)']);

        // Assert
        expect(result.status).toBe(128);
        expect(result.stdout).toBe('');
      },
      LIVE_TIMEOUT_MS,
    );
  },
);
