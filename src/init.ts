import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ensureCertificates, type CertDeps } from './cert-store.ts';
import { CONFIG_FILE, DEFAULT_CONFIG, loadInterceptHosts } from './config.ts';
import { newKeyHex } from './key.ts';
import type { SecretStore } from './keychain.ts';
import { TouchIdError, type TouchIdOps } from './touchid.ts';
import { TOUCHID_FILE } from './touchid-store.ts';

const CREATED_KEY =
  'created a key in the Keychain (macOS will ask for your password when amygdala starts)';

/** Overrides the data folder; development uses ~/.amygdala-dev, never the real one. */
export const DATA_DIR_ENV = 'AMYGDALA_DIR';
// Owner only: the folder holds the config now and the audit log later.
const FOLDER_MODE = 0o700;

/** `init` can't go on; nothing after the failing step was done. */
export class InitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InitError';
  }
}

/** The data folder: AMYGDALA_DIR if set, else ~/.amygdala, as a full path. */
export function dataDir(env: Readonly<Record<string, string | undefined>>, home = homedir()) {
  const chosen = env[DATA_DIR_ENV];
  return chosen === undefined || chosen === '' ? join(home, '.amygdala') : resolve(chosen);
}

/** What `init` reaches outside itself through: the main key's store, and the certificates'. */
export interface InitDeps extends CertDeps {
  readonly store: SecretStore;
  /** The Touch ID helper; without it the key lives in the Keychain alone (decision 47). */
  readonly touchId?: TouchIdOps;
}

/** The line for a new key: wrapped under Touch ID too when this Mac can, else why not. */
function newKeyLine(dir: string, key: string, touchId: TouchIdOps | undefined): string {
  if (touchId === undefined) return CREATED_KEY;
  const available = touchId.available();
  if (!available.ok) return `${CREATED_KEY} · Touch ID not used: ${available.reason}`;
  try {
    touchId.wrap(join(dir, TOUCHID_FILE), key);
  } catch (error) {
    if (!(error instanceof TouchIdError)) throw error;
    return `${CREATED_KEY} · Touch ID not used: ${error.message}`;
  }
  return 'created a key in the Keychain and under Touch ID (amygdala asks for your finger, Apple Watch or password when it starts)';
}

/** The line for a key already there; nothing is read, so nothing prompts. */
function keptKeyLine(dir: string, touchId: TouchIdOps | undefined): string {
  if (existsSync(join(dir, TOUCHID_FILE)))
    return 'kept    the key in the Keychain and under Touch ID';
  return touchId?.available().ok === true
    ? 'kept    the key in the Keychain · run `amygdala key touch-id` to unlock it with Touch ID'
    : 'kept    the key in the Keychain';
}

/**
 * Sets up the data folder `dir`: the folder, its key in `store`, a default config and the
 * certificates for its intercept hosts. Anything good is kept, so running it twice changes
 * nothing; certificates are renewed when the hosts change or they near expiry. Returns one line
 * per item.
 */
export function init(dir: string, deps: InitDeps): string[] {
  const { store } = deps;
  const lines: string[] = [];
  const folder = statSync(dir, { throwIfNoEntry: false });
  if (folder === undefined) {
    // The umask can only narrow this mode, never widen it.
    mkdirSync(dir, { recursive: true, mode: FOLDER_MODE });
    lines.push(`created ${dir} (owner only)`);
  } else if (folder.isDirectory()) {
    lines.push(`kept    ${dir}`);
  } else {
    throw new InitError(`${dir} exists and is not a folder`);
  }
  // By name only, so a rerun never makes macOS ask for the keychain password.
  if (store.has(dir)) {
    lines.push(keptKeyLine(dir, deps.touchId));
  } else {
    const key = newKeyHex();
    store.add(dir, key);
    lines.push(newKeyLine(dir, key, deps.touchId));
  }
  const file = join(dir, CONFIG_FILE);
  if (statSync(file, { throwIfNoEntry: false }) === undefined) {
    writeFileSync(file, DEFAULT_CONFIG, { mode: 0o600, flag: 'wx' });
    lines.push(`created ${file} (add a detector before starting)`);
  } else {
    lines.push(`kept    ${file}`);
  }
  lines.push(ensureCertificates(dir, loadInterceptHosts(dir), deps));
  return lines;
}
