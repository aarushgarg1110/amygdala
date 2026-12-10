import { describe, test } from 'vitest';

describe('TouchIdStore', () => {
  test.todo('reads the Keychain and never runs the helper when there is no key.touchid (S1)');
  test.todo('returns the key the helper unwraps and never reads the Keychain (S2)');
  test.todo('refuses when the prompt is canceled, without a second prompt (S3)');
  test.todo('refuses when there is no screen to prompt on (S4)');
  test.todo('falls back to the Keychain when the Touch ID key is unusable, keeping why (S5)');
  test.todo('lets an unknown helper failure through without reading the Keychain (S6)');
  test.todo('passes has, add and remove to the Keychain, and remove deletes key.touchid (S7)');
});
