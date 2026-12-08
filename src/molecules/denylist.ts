import { createHmac } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The denylist's folder in the data folder, and the files in it that hold digests. */
export const DENYLIST_DIR = 'denylist';
export const DENYLIST_SUFFIX = '.hmac';
const DIGEST = /^[0-9a-f]{64}$/;
// No ":" in it, so it can never be a placeholder's input (`<kind>:<name>\0<canonical>`).
const DOMAIN = 'denylist\0inchikey14\0';

/** A denylist file can't be used; the message names the file and line, never what the line says. */
export class DenylistError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DenylistError';
  }
}

/**
 * The digest a structure is listed under: HMAC-SHA256 of its InChIKey first block with the data
 * folder's key, so a list is useless without the key, and a key never shows which compounds it holds.
 */
export function denylistDigest(key: Uint8Array, block: string): string {
  return createHmac('sha256', key).update(`${DOMAIN}${block}`).digest('hex');
}

/** Every digest in `<dir>/denylist/*.hmac`, one per line. A missing folder is an empty list. */
export function readDenylist(dir: string): ReadonlySet<string> {
  const folder = join(dir, DENYLIST_DIR);
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
    throw error;
  }
  const digests = new Set<string>();
  for (const name of names.filter((entry) => entry.endsWith(DENYLIST_SUFFIX)).sort()) {
    const file = join(folder, name);
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (line === '') return;
        if (!DIGEST.test(line)) {
          throw new DenylistError(
            `${file}:${String(i + 1)}: not a 64-character lowercase hex digest`,
          );
        }
        digests.add(line);
      });
  }
  return digests;
}
