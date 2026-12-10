import { describe, test } from 'vitest';

describe('amygdala key', () => {
  test.todo('wraps the Keychain key under Touch ID with one Keychain read (K1)');
  test.todo('replaces an old key.touchid through a temporary file (K2)');
  test.todo('refuses when Touch ID is unavailable, without reading the Keychain (K3)');
  test.todo('refuses when there is no key (K4)');
  test.todo('refuses and writes nothing when the Keychain dialog is denied (K5)');
  test.todo('goes back to the Keychain password by deleting key.touchid only (K6)');
  test.todo('shows usage for a missing, unknown or extra word (K7)');
});
