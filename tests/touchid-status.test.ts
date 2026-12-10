import { describe, test } from 'vitest';

describe('status and the start log with Touch ID', () => {
  test.todo('shows Touch ID when the key unlocked that way (T1)');
  test.todo('shows the Keychain fallback with why, and logs the advice at start (T2)');
  test.todo('shows the Keychain password when there is no Touch ID file (T3)');
  test.todo("shows no key line for an older proxy's status (T4)");
});
