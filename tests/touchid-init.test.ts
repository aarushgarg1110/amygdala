import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { init } from '../src/init.ts';
import { NOT_BUILT, TouchIdError } from '../src/touchid.ts';
import { TOUCHID_FILE } from '../src/touchid-store.ts';
import { depsFor } from './deps.ts';
import { MemoryStore } from './memory-store.ts';
import { fakeTouchId, type FakeOptions } from './touchid-fake.ts';

const CREATED =
  'created a key in the Keychain (macOS will ask for your password when amygdala starts)';
const KEY = 'ab'.repeat(32);
const PARENTS: string[] = [];
afterEach(() => {
  for (const dir of PARENTS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshDir(): string {
  const parent = mkdtempSync(join(tmpdir(), 'amygdala-init-touchid-'));
  PARENTS.push(parent);
  return join(parent, 'data');
}

/** init's key line for a fresh or existing folder, with the fake helper answering. */
function keyLine(dir: string, store: MemoryStore, options: FakeOptions) {
  const fake = fakeTouchId(options);
  const lines = init(dir, depsFor(store, { touchId: fake.ops }));
  return { line: lines[1], fake };
}

describe('init with Touch ID', () => {
  test('wraps the new key under Touch ID when it is available (I1)', () => {
    // Arrange
    const dir = freshDir();
    const store = new MemoryStore();

    // Act
    const { line, fake } = keyLine(dir, store, {});

    // Assert: the same key in both places
    expect(line).toBe(
      'created a key in the Keychain and under Touch ID (amygdala asks for your finger, Apple Watch or password when it starts)',
    );
    expect(fake.wrapped.get(join(dir, TOUCHID_FILE))).toBe(store.secrets.get(dir));
    expect(store.secrets.get(dir)).toMatch(/^[0-9a-f]{64}$/);
  });

  test('keeps the Keychain only and says the helper is not built (I2)', () => {
    // Arrange
    const dir = freshDir();

    // Act
    const { line, fake } = keyLine(dir, new MemoryStore(), {
      available: { ok: false, reason: NOT_BUILT },
    });

    // Assert
    expect(line).toBe(`${CREATED} · Touch ID not used: not built: npm run add-touchid`);
    expect(fake.calls).toEqual(['available']);
    expect(existsSync(join(dir, TOUCHID_FILE))).toBe(false);
  });

  test('keeps the Keychain only and says why there is no Secure Enclave (I3)', () => {
    // Act
    const { line } = keyLine(freshDir(), new MemoryStore(), {
      available: { ok: false, reason: 'this Mac has no Secure Enclave' },
    });

    // Assert
    expect(line).toBe(`${CREATED} · Touch ID not used: this Mac has no Secure Enclave`);
  });

  test('keeps the Keychain key and succeeds when wrapping fails (I4)', () => {
    // Arrange
    const dir = freshDir();
    const store = new MemoryStore();
    const failure = new TouchIdError('the Touch ID helper could not wrap the key (exit 2): no');

    // Act
    const { line } = keyLine(dir, store, { wrapError: failure });

    // Assert
    expect(line).toBe(`${CREATED} · Touch ID not used: ${failure.message}`);
    expect(store.secrets.get(dir)).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(join(dir, TOUCHID_FILE))).toBe(false);
    // Anything but a helper refusal is a bug and still crashes.
    expect(() => keyLine(freshDir(), new MemoryStore(), { wrapError: new Error('bug') })).toThrow(
      'bug',
    );
  });

  test('suggests amygdala key touch-id for a kept key, reading nothing (I5)', () => {
    // Arrange
    const dir = freshDir();
    mkdirSync(dir);
    const store = new MemoryStore();
    store.secrets.set(dir, KEY);

    // Act
    const available = keyLine(dir, store, {});
    const unavailable = keyLine(dir, store, { available: { ok: false, reason: NOT_BUILT } });

    // Assert
    expect(available.line).toBe(
      'kept    the key in the Keychain · run `amygdala key touch-id` to unlock it with Touch ID',
    );
    expect(unavailable.line).toBe('kept    the key in the Keychain');
    expect(store.calls.filter((call) => call.startsWith('read '))).toEqual([]);
    expect(available.fake.calls).toEqual(['available']);
  });

  test('says a kept key is also under Touch ID, reading nothing (I6)', () => {
    // Arrange
    const dir = freshDir();
    mkdirSync(dir);
    writeFileSync(join(dir, TOUCHID_FILE), 'wrapped');
    const store = new MemoryStore();
    store.secrets.set(dir, KEY);

    // Act
    const { line, fake } = keyLine(dir, store, {});

    // Assert
    expect(line).toBe('kept    the key in the Keychain and under Touch ID');
    expect(store.calls.filter((call) => call.startsWith('read '))).toEqual([]);
    expect(fake.calls).toEqual([]);
  });
});
