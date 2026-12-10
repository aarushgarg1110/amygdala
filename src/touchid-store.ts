import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { KeychainError, type SecretStore, type Unlock } from './keychain.ts';
import type { TouchIdOps } from './touchid.ts';

/** The key wrapped under this Mac's Secure Enclave, in the data folder (decision 47). */
export const TOUCHID_FILE = 'key.touchid';
const REASON = "unlock amygdala's key";

/**
 * The main key's store when Touch ID is set up: reads unwrap `key.touchid` behind Touch ID, and
 * the Keychain item stays the backup, read only when Touch ID can't work on this Mac. A canceled
 * prompt, or no screen to show one on, refuses: it never turns into a second, password prompt.
 */
export class TouchIdStore implements SecretStore {
  readonly #keychain: SecretStore;
  readonly #touchId: TouchIdOps;
  readonly #unlocks = new Map<string, Unlock>();

  constructor(keychain: SecretStore, touchId: TouchIdOps) {
    this.#keychain = keychain;
    this.#touchId = touchId;
  }

  has(account: string): boolean {
    return this.#keychain.has(account);
  }

  read(account: string): string | undefined {
    const file = join(account, TOUCHID_FILE);
    if (!existsSync(file)) return this.#fromKeychain(account, { via: 'keychain' });
    const result = this.#touchId.unwrap(file, REASON);
    switch (result.kind) {
      case 'key':
        this.#unlocks.set(account, { via: 'touch-id' });
        return result.hex;
      case 'canceled':
        throw new KeychainError('the Touch ID prompt was canceled, so amygdala has no key');
      case 'no-ui':
        throw new KeychainError(
          'there is no screen to show the Touch ID prompt on, so amygdala has no key',
        );
      case 'unusable':
        return this.#fromKeychain(account, { via: 'keychain', fallback: result.why });
    }
  }

  add(account: string, secret: string): void {
    this.#keychain.add(account, secret);
  }

  remove(account: string): void {
    this.#keychain.remove(account);
    rmSync(join(account, TOUCHID_FILE), { force: true });
  }

  unlockOf(account: string): Unlock | undefined {
    return this.#unlocks.get(account);
  }

  #fromKeychain(account: string, unlock: Unlock): string | undefined {
    this.#unlocks.set(account, unlock);
    return this.#keychain.read(account);
  }
}
