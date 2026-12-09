import { createHmac } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

/** The denylist's folder in the data folder; each detector keeps its lists in its own folder. */
export const DENYLIST_DIR = 'denylist';
export const LIST_SUFFIX = '.hmac';
/** A list's name: lowercase letters, digits and hyphens, so it can never be a path. */
export const LIST_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DIGEST = /^[0-9a-f]{64}$/;
// No ":" in either, so neither can ever be a placeholder's input (`<kind>:<name>\0<canonical>`).
const DOMAIN = 'denylist\0inchikey14\0';
const CHECK_DOMAIN = 'denylist-check\0v1';
const CHECK_CHARS = 16;
const HEADER =
  /^# amygdala denylist v1 kind=smiles scheme=inchikey14 check=([0-9a-f]{16}) rows=(\d+) keys=(\d+) added=(\S+)$/;
// Owner only: the folder's names and sizes say what is protected, if nothing else.
const FOLDER_MODE = 0o700;
const FILE_MODE = 0o600;

/** A denylist can't be used; the message names the file and line, never what the line says. */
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

/** What a list records of the key that made it: enough to tell another key, nothing more. */
export const keyCheck = (key: Uint8Array): string =>
  createHmac('sha256', key).update(CHECK_DOMAIN).digest('hex').slice(0, CHECK_CHARS);

/** One named list, as its header describes it. */
export interface ListInfo {
  readonly name: string;
  readonly file: string;
  readonly check: string;
  readonly rows: number;
  readonly keys: number;
  readonly added: string;
}

/** A detector's lists, and the union of their digests. */
export interface Denylist {
  readonly lists: readonly ListInfo[];
  readonly digests: ReadonlySet<string>;
}

const folderOf = (dir: string, detector: string) => join(dir, DENYLIST_DIR, detector);

function fileOf(dir: string, detector: string, name: string): string {
  if (!LIST_NAME.test(name)) {
    throw new DenylistError('a list name is lowercase letters, digits and hyphens');
  }
  return join(folderOf(dir, detector), `${name}${LIST_SUFFIX}`);
}

/** One list file: its header, then one digest per line. */
function readList(file: string, name: string): { info: ListInfo; digests: string[] } {
  const lines = readFileSync(file, 'utf8').split('\n');
  const fields = HEADER.exec(String(lines[0]));
  if (fields === null) throw new DenylistError(`${file}:1: not an amygdala denylist header`);
  const digests: string[] = [];
  lines.slice(1).forEach((line, i) => {
    if (line === '') return;
    if (!DIGEST.test(line)) {
      throw new DenylistError(`${file}:${String(i + 2)}: not a 64-character lowercase hex digest`);
    }
    digests.push(line);
  });
  const info = {
    name,
    file,
    check: String(fields[1]),
    rows: Number(fields[2]),
    keys: Number(fields[3]),
    added: String(fields[4]),
  };
  return { info, digests };
}

/** Every list of `detector` in the data folder `dir`. A missing folder holds no lists. */
export function readDenylist(dir: string, detector: string): Denylist {
  const folder = folderOf(dir, detector);
  let entries: string[];
  try {
    entries = readdirSync(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { lists: [], digests: new Set() };
    throw error;
  }
  const lists: ListInfo[] = [];
  const digests = new Set<string>();
  for (const entry of entries.filter((name) => name.endsWith(LIST_SUFFIX)).sort()) {
    const read = readList(join(folder, entry), entry.slice(0, -LIST_SUFFIX.length));
    lists.push(read.info);
    for (const digest of read.digests) digests.add(digest);
  }
  return { lists, digests };
}

/** Throws unless every list was made with `key`: another key's list would match nothing. */
export function checkKey(denylist: Denylist, key: Uint8Array): void {
  const check = keyCheck(key);
  const other = denylist.lists.find((list) => list.check !== check);
  if (other !== undefined) {
    throw new DenylistError(`${other.file} was made with another key: import it again`);
  }
}

/** What writing a list changed. */
export interface Written {
  readonly keys: number;
  readonly added: number;
  readonly gone: number;
}

/** How a write meets a list of the same name: add to it (the default, #126), or swap it whole. */
export type WriteMode = 'append' | 'replace';

/** Whether `detector` has a list called `name` in the data folder `dir`. */
export const listExists = (dir: string, detector: string, name: string): boolean =>
  existsSync(fileOf(dir, detector, name));

/**
 * Writes the list `name` of `detector` from InChIKey first blocks. `append` adds them to any list
 * of that name and removes nothing, so an import of only new rows can never shrink it; `replace`
 * swaps the list whole. Either way in one step: a temporary file, then a rename.
 */
export function writeList(
  dir: string,
  detector: string,
  name: string,
  list: { readonly key: Uint8Array; readonly blocks: ReadonlySet<string>; readonly rows: number },
  now: Date,
  mode: WriteMode,
): Written {
  const file = fileOf(dir, detector, name);
  const folder = folderOf(dir, detector);
  mkdirSync(folder, { recursive: true, mode: FOLDER_MODE });
  chmodSync(folder, FOLDER_MODE);
  const existing = existsSync(file) ? readList(file, name) : undefined;
  const before = new Set(existing?.digests ?? []);
  const fresh = new Set([...list.blocks].map((block) => denylistDigest(list.key, block)));
  let rows = list.rows;
  if (mode === 'append' && existing !== undefined) {
    if (existing.info.check !== keyCheck(list.key)) {
      throw new DenylistError(`${file} was made with another key: import it with --replace`);
    }
    // Nothing new: the file stays as it was, its date included.
    if ([...fresh].every((digest) => before.has(digest))) {
      return { keys: before.size, added: 0, gone: 0 };
    }
    for (const digest of before) fresh.add(digest);
    rows += existing.info.rows;
  }
  const digests = [...fresh].sort();
  const header = `# amygdala denylist v1 kind=smiles scheme=inchikey14 check=${keyCheck(list.key)} rows=${String(rows)} keys=${String(digests.length)} added=${now.toISOString()}`;
  const temporary = `${file}.tmp`;
  rmSync(temporary, { force: true });
  writeFileSync(temporary, `${[header, ...digests].join('\n')}\n`, { mode: FILE_MODE });
  renameSync(temporary, file);
  const after = new Set(digests);
  return {
    keys: digests.length,
    added: digests.filter((digest) => !before.has(digest)).length,
    gone: [...before].filter((digest) => !after.has(digest)).length,
  };
}

/** Removes the list `name` of `detector`; returns how many keys it held. */
export function removeList(dir: string, detector: string, name: string): number {
  const file = fileOf(dir, detector, name);
  if (!existsSync(file)) throw new DenylistError(`no list named "${name}"`);
  const { info } = readList(file, name);
  rmSync(file);
  return info.keys;
}
