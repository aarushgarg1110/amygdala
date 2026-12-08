// The audit log (B4, plan 4.4): one JSON line per request in the data folder, never a value.
import { appendFileSync, existsSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const AUDIT_FILE = 'audit.jsonl';
/** Past this the file is rotated, and this many old ones are kept: 60 MiB at most. */
export const MAX_AUDIT_BYTES = 10 * 1024 * 1024;
export const KEPT_AUDIT_FILES = 5;
// Owner only: the counts and paths say what a session did, if not what it said.
const FILE_MODE = 0o600;

/** The audit line couldn't be written, so what it describes must not happen. */
export class AuditError extends Error {
  constructor(code: string, options?: ErrorOptions) {
    super(`the audit log can't be written (${code})`, options);
    this.name = 'AuditError';
  }
}

export interface AuditLog {
  /** Appends `entry` as one line; throws an AuditError when it can't. */
  write(entry: Readonly<Record<string, unknown>>): void;
}

export interface AuditOptions {
  readonly maxBytes?: number;
  readonly kept?: number;
}

/** `audit.jsonl` as `audit.<n>.jsonl`. */
const rotated = (dir: string, n: number) =>
  join(dir, AUDIT_FILE.replace(/\.jsonl$/, `.${String(n)}.jsonl`));

const sizeOf = (file: string) => {
  try {
    return statSync(file).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
};

/** Shifts audit.<n> up by one, the oldest renamed over and so dropped, then the file to audit.1. */
function rotate(dir: string, file: string, kept: number) {
  for (let n = kept - 1; n >= 1; n -= 1) {
    if (existsSync(rotated(dir, n))) renameSync(rotated(dir, n), rotated(dir, n + 1));
  }
  renameSync(file, rotated(dir, 1));
}

/** The audit log of the data folder `dir`. */
export function openAudit(dir: string, options: AuditOptions = {}): AuditLog {
  const maxBytes = options.maxBytes ?? MAX_AUDIT_BYTES;
  const kept = options.kept ?? KEPT_AUDIT_FILES;
  const file = join(dir, AUDIT_FILE);
  return {
    write(entry) {
      const line = `${JSON.stringify(entry)}\n`;
      try {
        const size = sizeOf(file);
        if (size > 0 && size + Buffer.byteLength(line) > maxBytes) rotate(dir, file, kept);
        appendFileSync(file, line, { mode: FILE_MODE });
      } catch (error) {
        throw new AuditError(String((error as NodeJS.ErrnoException).code), { cause: error });
      }
    },
  };
}
