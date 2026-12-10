import { describe, test } from 'vitest';

describe('init with Touch ID', () => {
  test.todo('wraps the new key under Touch ID when it is available (I1)');
  test.todo('keeps the Keychain only and says the helper is not built (I2)');
  test.todo('keeps the Keychain only and says why there is no Secure Enclave (I3)');
  test.todo('keeps the Keychain key and succeeds when wrapping fails (I4)');
  test.todo('suggests amygdala key touch-id for a kept key, reading nothing (I5)');
  test.todo('says a kept key is also under Touch ID, reading nothing (I6)');
});
