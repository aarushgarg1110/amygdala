import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { KeychainError } from '../src/keychain.ts';
import { refusalOf } from '../src/run.ts';
import { TouchIdError } from '../src/touchid.ts';
import { TOUCHID_FILE, TouchIdStore } from '../src/touchid-store.ts';
import { MemoryStore } from './memory-store.ts';
import { fakeTouchId, type FakeOptions } from './touchid-fake.ts';

const KEYCHAIN_KEY = 'ab'.repeat(32);
const ENCLAVE_KEY = 'cd'.repeat(32);
const DIRS: string[] = [];
afterEach(() => {
  for (const dir of DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A data folder whose Keychain holds a key, with or without a key.touchid. */
function setup(options: FakeOptions, { wrapped = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'amygdala-store-'));
  DIRS.push(dir);
  const keychain = new MemoryStore();
  keychain.secrets.set(dir, KEYCHAIN_KEY);
  if (wrapped) writeFileSync(join(dir, TOUCHID_FILE), 'wrapped');
  const fake = fakeTouchId(options);
  return { dir, keychain, fake, store: new TouchIdStore(keychain, fake.ops) };
}

const keychainReads = (keychain: MemoryStore) =>
  keychain.calls.filter((call) => call.startsWith('read ')).length;

describe('TouchIdStore', () => {
  test('reads the Keychain and never runs the helper when there is no key.touchid (S1)', () => {
    // Arrange
    const { dir, keychain, fake, store } = setup({}, { wrapped: false });

    // Act
    const key = store.read(dir);

    // Assert
    expect(key).toBe(KEYCHAIN_KEY);
    expect(fake.calls).toEqual([]);
    expect(keychainReads(keychain)).toBe(1);
    expect(store.unlockOf(dir)).toEqual({ via: 'keychain' });
  });

  test('returns the key the helper unwraps and never reads the Keychain (S2)', () => {
    // Arrange
    const { dir, keychain, fake, store } = setup({ unwrap: { kind: 'key', hex: ENCLAVE_KEY } });

    // Act
    const key = store.read(dir);

    // Assert
    expect(key).toBe(ENCLAVE_KEY);
    expect(fake.calls).toEqual([`unwrap ${join(dir, TOUCHID_FILE)} unlock amygdala's key`]);
    expect(keychainReads(keychain)).toBe(0);
    expect(store.unlockOf(dir)).toEqual({ via: 'touch-id' });
  });

  test('refuses when the prompt is canceled, without a second prompt (S3)', () => {
    // Arrange
    const { dir, keychain, store } = setup({ unwrap: { kind: 'canceled' } });

    // Act and Assert
    expect(() => store.read(dir)).toThrow(
      new KeychainError('the Touch ID prompt was canceled, so amygdala has no key'),
    );
    expect(keychainReads(keychain)).toBe(0);
  });

  test('refuses when there is no screen to prompt on (S4)', () => {
    // Arrange
    const { dir, keychain, store } = setup({ unwrap: { kind: 'no-ui' } });

    // Act and Assert
    expect(() => store.read(dir)).toThrow(
      new KeychainError(
        'there is no screen to show the Touch ID prompt on, so amygdala has no key',
      ),
    );
    expect(keychainReads(keychain)).toBe(0);
  });

  test.each(['helper crashed', 'not built: npm run add-touchid', '/d/key.touchid is damaged'])(
    'falls back to the Keychain when the Touch ID key is unusable, keeping why (S5: %s)',
    (why) => {
      // Arrange
      const { dir, keychain, store } = setup({ unwrap: { kind: 'unusable', why } });

      // Act
      const key = store.read(dir);

      // Assert
      expect(key).toBe(KEYCHAIN_KEY);
      expect(keychainReads(keychain)).toBe(1);
      expect(store.unlockOf(dir)).toEqual({ via: 'keychain', fallback: why });
    },
  );

  test('lets an unknown helper failure through without reading the Keychain (S6)', () => {
    // Arrange
    const failure = new TouchIdError('the Touch ID helper failed (exit 9): odd');
    const { dir, keychain, store } = setup({
      unwrap: () => {
        throw failure;
      },
    });

    // Act and Assert: a refusal, so the command says why and exits 1 rather than crashing
    expect(() => store.read(dir)).toThrow(failure);
    expect(keychainReads(keychain)).toBe(0);
    expect(store.unlockOf(dir)).toBeUndefined();
    expect(refusalOf(failure)).toBe('the Touch ID helper failed (exit 9): odd');
  });

  test('passes has, add and remove to the Keychain, and remove deletes key.touchid (S7)', () => {
    // Arrange
    const { dir, keychain, fake, store } = setup({});
    const other = join(dir, 'other');

    // Act
    const found = store.has(dir);
    store.add(other, ENCLAVE_KEY);
    store.remove(dir);

    // Assert
    expect(found).toBe(true);
    expect(keychain.secrets.get(other)).toBe(ENCLAVE_KEY);
    expect(keychain.secrets.has(dir)).toBe(false);
    expect(existsSync(join(dir, TOUCHID_FILE))).toBe(false);
    expect(keychain.calls).toEqual([`has ${dir}`, `add ${other}`, `remove ${dir}`]);
    expect(fake.calls).toEqual([]);
  });
});
