import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { KeychainError } from '../src/keychain.ts';
import { run, type Deps } from '../src/run.ts';
import { NOT_BUILT, TouchIdError } from '../src/touchid.ts';
import { TOUCHID_FILE } from '../src/touchid-store.ts';
import { depsFor } from './deps.ts';
import { MemoryStore } from './memory-store.ts';
import { fakeTouchId, type FakeOptions } from './touchid-fake.ts';

const KEY = 'ab'.repeat(32);
const NOW_TOUCH_ID =
  'the key now unlocks with Touch ID; the Keychain item stays as the backup\na running proxy keeps the key it has; the next start asks for Touch ID\n';
const DIRS: string[] = [];
afterEach(() => {
  for (const dir of DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A Keychain whose dialog is denied. */
class DenyingStore extends MemoryStore {
  override read(account: string): string | undefined {
    this.calls.push(`read ${account}`);
    throw new KeychainError('the Keychain dialog was denied, so amygdala has no key');
  }
}

/** A data folder, its Keychain (holding KEY unless told otherwise) and `run` for it. */
function folder(options: FakeOptions = {}, keychain = new MemoryStore(), { hasKey = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'amygdala-key-'));
  DIRS.push(dir);
  if (hasKey) keychain.secrets.set(dir, KEY);
  const fake = fakeTouchId(options);
  // The store stands for the Touch ID store: `key` must never read through it.
  const store = new MemoryStore();
  const deps: Deps = {
    ...depsFor(store, { touchId: fake.ops }),
    env: { AMYGDALA_DIR: dir },
    keychain,
  };
  return {
    dir,
    file: join(dir, TOUCHID_FILE),
    keychain,
    store,
    fake,
    key: (...words: string[]) => run(['key', ...words], deps),
  };
}

const reads = (store: MemoryStore) => store.calls.filter((call) => call.startsWith('read ')).length;

describe('amygdala key', () => {
  test('wraps the Keychain key under Touch ID with one Keychain read (K1)', () => {
    // Arrange
    const { file, keychain, store, fake, key } = folder();

    // Act
    const outcome = key('touch-id');

    // Assert: wrapped to a temporary name, then renamed into place
    expect(outcome).toEqual({ exitCode: 0, stdout: NOW_TOUCH_ID, stderr: '' });
    expect(readFileSync(file, 'utf8')).toBe(`wrapped ${KEY}`);
    expect(reads(keychain)).toBe(1);
    expect(reads(store)).toBe(0);
    expect(fake.calls).toEqual(['available', `wrap ${file}.new-${String(process.pid)}`]);
  });

  test('replaces an old key.touchid through a temporary file (K2)', () => {
    // Arrange
    const { dir, file, key } = folder();
    writeFileSync(file, 'old and broken');

    // Act
    const outcome = key('touch-id');

    // Assert
    expect(outcome.exitCode).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(`wrapped ${KEY}`);
    expect(readdirSync(dir)).toEqual([TOUCHID_FILE]);
  });

  test('refuses when Touch ID is unavailable, without reading the Keychain (K3)', () => {
    // Arrange
    const { file, keychain, key } = folder({ available: { ok: false, reason: NOT_BUILT } });
    const bare = folder();
    const noHelper = run(['key', 'touch-id'], {
      ...depsFor(new MemoryStore()),
      env: { AMYGDALA_DIR: bare.dir },
    });

    // Act
    const outcome = key('touch-id');

    // Assert
    expect(outcome).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: 'amygdala key: Touch ID is not available: not built: npm run add-touchid\n',
    });
    expect(reads(keychain)).toBe(0);
    expect(existsSync(file)).toBe(false);
    expect(noHelper.stderr).toBe('amygdala key: Touch ID is not available: no Touch ID helper\n');
  });

  test('refuses when there is no key (K4)', () => {
    // Arrange
    const { dir, file, fake, key } = folder({}, new MemoryStore(), { hasKey: false });

    // Act
    const outcome = key('touch-id');

    // Assert
    expect(outcome).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `amygdala key: no key for ${dir}: run \`amygdala init\`\n`,
    });
    expect(existsSync(file)).toBe(false);
    expect(fake.calls).toEqual(['available']);
  });

  test('refuses and writes nothing when the Keychain dialog is denied (K5)', () => {
    // Arrange
    const denied = folder({}, new DenyingStore());
    const failing = folder({
      wrapError: new TouchIdError('the Touch ID helper could not wrap the key (exit 2): no'),
    });

    // Act
    const deniedOutcome = denied.key('touch-id');
    const failingOutcome = failing.key('touch-id');

    // Assert: no key file and no temporary file left in either folder
    expect(deniedOutcome).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: 'amygdala key: the Keychain dialog was denied, so amygdala has no key\n',
    });
    expect(failingOutcome.stderr).toBe(
      'amygdala key: the Touch ID helper could not wrap the key (exit 2): no\n',
    );
    expect(readdirSync(denied.dir)).toEqual([]);
    expect(readdirSync(failing.dir)).toEqual([]);
  });

  test('goes back to the Keychain password by deleting key.touchid only (K6)', () => {
    // Arrange
    const { file, keychain, fake, key } = folder();
    writeFileSync(file, 'wrapped');

    // Act
    const first = key('password');
    const second = key('password');

    // Assert
    expect(first).toEqual({
      exitCode: 0,
      stdout: 'the key now unlocks with the Keychain password\n',
      stderr: '',
    });
    expect(second.stdout).toBe('the key already unlocks with the Keychain password\n');
    expect(existsSync(file)).toBe(false);
    expect(keychain.calls).toEqual([]);
    expect(fake.calls).toEqual([]);
  });

  test.each([[[]], [['bogus']], [['touch-id', 'extra']], [['password', 'extra']]])(
    'shows usage for a missing, unknown or extra word (K7: %j)',
    (words) => {
      // Arrange
      const { key } = folder();

      // Act and Assert
      expect(key(...words)).toEqual({
        exitCode: 2,
        stdout: '',
        stderr: 'amygdala key: say touch-id or password. Run amygdala --help.\n',
      });
    },
  );

  test('is listed in the help', () => {
    // Act
    const help = run(['--help'], { ...depsFor(new MemoryStore()), env: {} }).stdout;

    // Assert
    expect(help).toMatch(/^ {2}key {8}touch-id {2}unlock the key with Touch ID/m);
  });
});

describe('amygdala key, edges', () => {
  test('reads the main store when no separate Keychain is given', () => {
    // Arrange
    const { dir, file } = folder();
    const store = new MemoryStore();
    store.secrets.set(dir, KEY);
    const fake = fakeTouchId();

    // Act
    const outcome = run(['key', 'touch-id'], {
      ...depsFor(store, { touchId: fake.ops }),
      env: { AMYGDALA_DIR: dir },
    });

    // Assert
    expect(outcome.exitCode).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(`wrapped ${KEY}`);
    expect(reads(store)).toBe(1);
  });

  test('lets a bug through instead of calling it a refusal, leaving no file', () => {
    // Arrange
    const { dir, key } = folder({ wrapError: new Error('bug') });

    // Act and Assert
    expect(() => key('touch-id')).toThrow('bug');
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('amygdala key, a failed rename', () => {
  test('leaves no temporary file when the rename fails after the wrap', () => {
    // Arrange: key.touchid is a folder with something in it, so the rename over it fails
    const { dir, file, key } = folder();
    mkdirSync(file);
    writeFileSync(join(file, 'inside'), 'x');

    // Act
    const outcome = key('touch-id');

    // Assert
    expect(outcome.exitCode).toBe(1);
    expect(outcome.stderr).toMatch(/^amygdala key: /);
    expect(readdirSync(dir)).toEqual([TOUCHID_FILE]);
  });
});
