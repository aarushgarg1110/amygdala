import { createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  DENYLIST_DIR,
  denylistDigest,
  DenylistError,
  readDenylist,
} from '../../src/molecules/denylist.ts';
import { KEY } from '../harness.ts';

const FOLDERS: string[] = [];
afterEach(() => {
  for (const folder of FOLDERS.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A data folder whose denylist folder holds `files` (name -> content), or none when undefined. */
function dataDir(files?: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'amygdala-denylist-'));
  FOLDERS.push(dir);
  if (files !== undefined) {
    mkdirSync(join(dir, DENYLIST_DIR));
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, DENYLIST_DIR, name), content);
    }
  }
  return dir;
}

const DIGESTS = ['a', 'b', 'c'].map((char) => char.repeat(64));

// E1b (#98): the denylist store, read side. Rows are #98's.
describe('denylist store', () => {
  test('reads one digest per line from every *.hmac file, ignoring other files (7)', () => {
    // Assemble
    const dir = dataDir({
      'one.hmac': `${String(DIGESTS[0])}\n${String(DIGESTS[1])}\n`,
      'two.hmac': String(DIGESTS[2]),
      'notes.txt': 'not a digest',
      '.DS_Store': 'binary',
    });

    // Act and assert
    expect([...readDenylist(dir)].sort()).toEqual(DIGESTS);
  });

  test.each([
    ['missing', undefined],
    ['empty', {}],
  ])('reads a %s folder as no entries (5, 9)', (label, files) => {
    expect(readDenylist(dataDir(files)).size).toBe(0);
  });

  test.each([
    ['63 characters', 'a'.repeat(63)],
    ['upper case', 'A'.repeat(64)],
    ['a SMILES', 'CC(=O)Oc1ccccc1C(=O)O'],
  ])(
    'refuses a malformed line, %s, naming its file and line but never its content (6)',
    (label, line) => {
      // Assemble
      const dir = dataDir({ 'list.hmac': `${String(DIGESTS[0])}\n${line}\n` });
      const file = join(dir, DENYLIST_DIR, 'list.hmac');

      // Act
      const read = () => readDenylist(dir);

      // Assert
      expect(read).toThrow(DenylistError);
      expect(read).toThrow(`${file}:2: not a 64-character lowercase hex digest`);
      expect(read).not.toThrow(line);
    },
  );

  test('passes on an error other than a missing folder', () => {
    // Assemble: a file where the folder should be.
    const dir = dataDir();
    writeFileSync(join(dir, DENYLIST_DIR), 'not a folder');

    // Act and assert
    expect(() => readDenylist(dir)).toThrow(expect.objectContaining({ code: 'ENOTDIR' }));
  });

  test('keys a digest with the data folder key, so another key matches nothing (8)', () => {
    // Assemble
    const other = Uint8Array.from(Array(32).keys(), (i) => 255 - i);
    const expected = createHmac('sha256', KEY)
      .update('denylist\0inchikey14\0BSYNRYMUTXBXSQ')
      .digest('hex');

    // Act
    const digest = denylistDigest(KEY, 'BSYNRYMUTXBXSQ');

    // Assert
    expect(digest).toBe(expected);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(denylistDigest(other, 'BSYNRYMUTXBXSQ')).not.toBe(digest);
  });
});

// E2a (#105): lists with a header and a key check. Rows are #105's.
describe('denylist lists', () => {
  test.skip("reads every list in the detector's folder, with its header (8)", () => undefined);
  test.skip.each(['a list made with another key', 'a bad header', 'a damaged digest'])(
    'refuses %s, naming the file, never a value (9)',
    () => undefined,
  );
});
