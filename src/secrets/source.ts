import { ITEM_NOT_FOUND, SECURITY, USER_CANCELED } from '../keychain.ts';
import { runProcess, type Run } from '../process.ts';

/** Where secrets come from: item names under a prefix, then one value at a time (decision 46). */
export interface SecretSource {
  /** The names of generic-password items that start with `prefix`, sorted; never a value. */
  names(prefix: string): readonly string[];
  /** The value stored under `name`; throws a SecretReadError naming the item, never the value. */
  value(name: string): string;
}

/** An item couldn't be read; the message names the item, never its value. */
export class SecretReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretReadError';
  }
}

const CLASS = /^class: (\S+)/;
// A service shown quoted, or as hex when it isn't plain text (security adds a quoted rendering).
const SERVICE = /^\s+"svce"<blob>=(?:0x([0-9A-F]+)|"(.*)")/;

/** The services of generic-password items in a `security dump-keychain` listing, which shows no values. */
export function servicesIn(dump: string): string[] {
  const names: string[] = [];
  let generic = false;
  for (const line of dump.split('\n')) {
    const kind = CLASS.exec(line);
    if (kind !== null) generic = kind[1] === '"genp"';
    const service = generic ? SERVICE.exec(line) : null;
    if (service === null) continue;
    const [, hex, quoted] = service;
    names.push(hex === undefined ? String(quoted) : Buffer.from(hex, 'hex').toString('utf8'));
  }
  return names;
}

/** The macOS Keychain through `/usr/bin/security`. */
export class KeychainSecrets implements SecretSource {
  readonly #run: Run;

  constructor(run: Run = runProcess) {
    this.#run = run;
  }

  names(prefix: string): readonly string[] {
    // Without -d the listing holds names and attributes only, and shows no dialog.
    const result = this.#run(SECURITY, ['dump-keychain']);
    if (result.status !== 0) {
      throw new SecretReadError(
        `the Keychain could not list its items (security exit ${String(result.status)})`,
      );
    }
    const names = servicesIn(result.stdout).filter((name) => name.startsWith(prefix));
    return [...new Set(names)].sort();
  }

  value(name: string): string {
    const result = this.#run(SECURITY, ['find-generic-password', '-s', name, '-w']);
    if (result.status === ITEM_NOT_FOUND) throw new SecretReadError(`no Keychain item "${name}"`);
    if (result.status === USER_CANCELED) {
      throw new SecretReadError(`the Keychain dialog for "${name}" was denied`);
    }
    if (result.status !== 0) {
      throw new SecretReadError(
        `the Keychain could not read "${name}" (security exit ${String(result.status)})`,
      );
    }
    // security ends the value with one line break of its own.
    return result.stdout.replace(/\n$/, '');
  }
}
