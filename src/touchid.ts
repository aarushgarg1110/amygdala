import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runProcess, type Run } from './process.ts';

/** The helper `npm run add-touchid` builds (decision 47); it holds no key of its own. */
export const TOUCHID_HELPER = fileURLToPath(
  new URL('../touchid/amygdala-touchid', import.meta.url),
);

// The helper's exit statuses (touchid/amygdala-touchid.swift).
const EXIT_OK = 0;
const EXIT_UNUSABLE = 3;
const EXIT_EXISTS = 4;
const EXIT_NO_SCREEN = 5;
const EXIT_CANCELED = 128;
const KEY_HEX = /^[0-9a-f]{64}$/;
/** Why Touch ID can't be used when the add-on was never built; the advice differs from the rest. */
export const NOT_BUILT = 'not built: npm run add-touchid';

/** The helper refused or failed; the message never holds the key. */
export class TouchIdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TouchIdError';
  }
}

export type Availability = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** What an unwrap came to; only `key` carries the key. */
export type Unwrapped =
  | { readonly kind: 'key'; readonly hex: string }
  | { readonly kind: 'canceled' }
  | { readonly kind: 'unusable'; readonly why: string }
  | { readonly kind: 'no-ui' };

// The helper's reason line. Its stderr never holds the key; its stdout is never quoted anywhere.
const reasonOf = (stderr: string) => stderr.split('\n', 1)[0]?.trim() ?? '';

/** Whether this Mac can wrap a key under its Secure Enclave, and why not. */
export function touchIdAvailable(helper = TOUCHID_HELPER, run: Run = runProcess): Availability {
  if (!existsSync(helper)) return { ok: false, reason: NOT_BUILT };
  const result = run(helper, ['available']);
  if (result.status === EXIT_OK) return { ok: true };
  return { ok: false, reason: reasonOf(result.stderr) || `exit ${String(result.status)}` };
}

/** Wraps `keyHex` into `file` under a new Secure Enclave key; never overwrites, never prompts. */
export function wrapKey(
  file: string,
  keyHex: string,
  helper = TOUCHID_HELPER,
  run: Run = runProcess,
): void {
  if (!KEY_HEX.test(keyHex)) {
    throw new TouchIdError('the key to wrap is not 64 lower-case hex characters');
  }
  if (!existsSync(helper)) throw new TouchIdError(`the Touch ID helper is ${NOT_BUILT}`);
  const result = run(helper, ['wrap', file], keyHex);
  if (result.status === EXIT_OK) return;
  if (result.status === EXIT_EXISTS)
    throw new TouchIdError(`${file} already exists: not overwritten`);
  throw new TouchIdError(
    `the Touch ID helper could not wrap the key (exit ${String(result.status)}): ${reasonOf(result.stderr)}`,
  );
}

/** Unwraps the key in `file` after the owner approves the prompt showing `reason`. */
export function unwrapKey(
  file: string,
  reason: string,
  helper = TOUCHID_HELPER,
  run: Run = runProcess,
): Unwrapped {
  if (!existsSync(helper)) return { kind: 'unusable', why: NOT_BUILT };
  const result = run(helper, ['unwrap', file, reason]);
  switch (result.status) {
    case EXIT_OK: {
      const hex = result.stdout.replace(/\n$/, '');
      return KEY_HEX.test(hex)
        ? { kind: 'key', hex }
        : { kind: 'unusable', why: 'the helper returned a malformed key' };
    }
    case EXIT_CANCELED:
      return { kind: 'canceled' };
    case EXIT_UNUSABLE:
      return { kind: 'unusable', why: reasonOf(result.stderr) || 'the key file is unusable' };
    case EXIT_NO_SCREEN:
      return { kind: 'no-ui' };
    // A signal, not a status: CryptoKit traps on a blob it can't parse (decision 47).
    case null:
      return { kind: 'unusable', why: 'helper crashed' };
    default:
      throw new TouchIdError(
        `the Touch ID helper failed (exit ${String(result.status)}): ${reasonOf(result.stderr)}`,
      );
  }
}

/** The three helper calls, as one dependency that init, the store and `key` can be handed. */
export interface TouchIdOps {
  available(): Availability;
  wrap(file: string, keyHex: string): void;
  unwrap(file: string, reason: string): Unwrapped;
}

/** The real helper calls. */
export const touchIdOps = (helper = TOUCHID_HELPER, run: Run = runProcess): TouchIdOps => ({
  available: () => touchIdAvailable(helper, run),
  wrap: (file, keyHex) => {
    wrapKey(file, keyHex, helper, run);
  },
  unwrap: (file, reason) => unwrapKey(file, reason, helper, run),
});
