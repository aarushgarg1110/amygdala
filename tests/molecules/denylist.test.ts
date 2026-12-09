import { createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  checkKey,
  DENYLIST_DIR,
  denylistDigest,
  DenylistError,
  keyCheck,
  readDenylist,
  removeList,
  writeList,
  type WriteMode,
} from '../../src/molecules/denylist.ts';
import { KEY } from '../harness.ts';

const FOLDERS: string[] = [];
afterEach(() => {
  for (const folder of FOLDERS.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const DETECTOR = 'structure';
const OTHER_KEY = Uint8Array.from(Array(32).keys(), (i) => 255 - i);
const NOW = new Date('2026-12-08T12:00:00.000Z');
const [ASPIRIN, CAFFEINE, IBUPROFEN] = ['BSYNRYMUTXBXSQ', 'RYYVLZVUVIJVGH', 'HEFNNWSXXWATRW'];

function dataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'amygdala-denylist-'));
  FOLDERS.push(dir);
  return dir;
}

const write = (
  dir: string,
  name: string,
  blocks: readonly string[],
  key = KEY,
  mode: WriteMode = 'replace',
) =>
  writeList(
    dir,
    DETECTOR,
    name,
    { key, blocks: new Set(blocks), rows: blocks.length + 1 },
    NOW,
    mode,
  );
const fileOf = (dir: string, name: string) => join(dir, DENYLIST_DIR, DETECTOR, `${name}.hmac`);

// E1b (#98) and E2a (#105): the denylist store. Rows are theirs.
describe('denylist store', () => {
  test('keys a digest with the data folder key, so another key matches nothing (#98 8)', () => {
    // Assemble
    const expected = createHmac('sha256', KEY)
      .update(`denylist\0inchikey14\0${ASPIRIN}`)
      .digest('hex');

    // Act
    const digest = denylistDigest(KEY, ASPIRIN);

    // Assert
    expect(digest).toBe(expected);
    expect(denylistDigest(OTHER_KEY, ASPIRIN)).not.toBe(digest);
    expect(keyCheck(KEY)).toMatch(/^[0-9a-f]{16}$/);
    expect(keyCheck(OTHER_KEY)).not.toBe(keyCheck(KEY));
  });

  test("reads every list in the detector's folder, with its header (8)", () => {
    // Assemble: two lists sharing aspirin, and files that are not lists.
    const dir = dataDir();
    write(dir, 'acas', [ASPIRIN, CAFFEINE]);
    write(dir, 'legacy', [ASPIRIN, IBUPROFEN]);
    writeFileSync(join(dir, DENYLIST_DIR, DETECTOR, 'notes.txt'), 'not a list');
    writeFileSync(join(dir, DENYLIST_DIR, DETECTOR, 'acas.hmac.tmp'), 'left by a crash');

    // Act
    const denylist = readDenylist(dir, DETECTOR);

    // Assert
    expect(denylist.lists).toEqual([
      {
        name: 'acas',
        file: fileOf(dir, 'acas'),
        check: keyCheck(KEY),
        rows: 3,
        keys: 2,
        added: NOW.toISOString(),
      },
      {
        name: 'legacy',
        file: fileOf(dir, 'legacy'),
        check: keyCheck(KEY),
        rows: 3,
        keys: 2,
        added: NOW.toISOString(),
      },
    ]);
    expect(denylist.digests).toEqual(
      new Set([ASPIRIN, CAFFEINE, IBUPROFEN].map((block) => denylistDigest(KEY, block))),
    );
    expect(() => {
      checkKey(denylist, KEY);
    }).not.toThrow();
  });

  test.each([
    ['missing', false],
    ['empty', true],
  ])('reads a %s folder as no lists (#98 5, 9)', (label, made) => {
    // Assemble
    const dir = dataDir();
    if (made) mkdirSync(join(dir, DENYLIST_DIR, DETECTOR), { recursive: true });

    // Act
    const denylist = readDenylist(dir, DETECTOR);

    // Assert
    expect([denylist.lists, denylist.digests.size]).toEqual([[], 0]);
  });

  test('refuses a list made with another key, naming the file (9)', () => {
    // Assemble
    const dir = dataDir();
    write(dir, 'acas', [ASPIRIN]);
    write(dir, 'old', [CAFFEINE], OTHER_KEY);

    // Act
    const check = () => {
      checkKey(readDenylist(dir, DETECTOR), KEY);
    };

    // Assert
    expect(check).toThrow(DenylistError);
    expect(check).toThrow(`${fileOf(dir, 'old')} was made with another key: import it again`);
  });

  test.each([
    ['a bad header', (good: string) => good.replace('denylist v1', 'denylist v9'), 1, 'header'],
    [
      'a damaged digest',
      (good: string) =>
        good.replace(/\n([0-9a-f]{64})\n/, '\nNOT-A-DIGEST-CC(=O)Oc1ccccc1C(=O)O\n'),
      2,
      'not a 64-character lowercase hex digest',
    ],
  ])('refuses %s, naming the file and line, never a value (9)', (label, damage, line, reason) => {
    // Assemble
    const dir = dataDir();
    write(dir, 'acas', [ASPIRIN, CAFFEINE]);
    const file = fileOf(dir, 'acas');
    writeFileSync(file, damage(readFileSync(file, 'utf8')));

    // Act
    const read = () => readDenylist(dir, DETECTOR);

    // Assert
    expect(read).toThrow(DenylistError);
    expect(read).toThrow(new RegExp(`^${file}:${String(line)}: .*${reason}`));
    expect(read).not.toThrow('CC(=O)');
  });

  test('passes on an error other than a missing folder', () => {
    // Assemble: a file where the folder should be.
    const dir = dataDir();
    mkdirSync(join(dir, DENYLIST_DIR));
    writeFileSync(join(dir, DENYLIST_DIR, DETECTOR), 'not a folder');

    // Act and assert
    expect(() => readDenylist(dir, DETECTOR)).toThrow(expect.objectContaining({ code: 'ENOTDIR' }));
  });

  test('writes sorted unique digests under a header, private, in one step (11)', () => {
    // Assemble: a folder already there and readable by others.
    const dir = dataDir();
    mkdirSync(join(dir, DENYLIST_DIR, DETECTOR), { recursive: true, mode: 0o755 });

    // Act
    const written = write(dir, 'acas', [CAFFEINE, ASPIRIN, ASPIRIN]);
    const [header, ...digests] = readFileSync(fileOf(dir, 'acas'), 'utf8').trimEnd().split('\n');

    // Assert
    expect(written).toEqual({ keys: 2, added: 2, gone: 0 });
    expect(header).toBe(
      `# amygdala denylist v1 kind=smiles scheme=inchikey14 check=${keyCheck(KEY)} rows=4 keys=2 added=${NOW.toISOString()}`,
    );
    expect(digests).toEqual([ASPIRIN, CAFFEINE].map((block) => denylistDigest(KEY, block)).sort());
    expect(statSync(fileOf(dir, 'acas')).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, DENYLIST_DIR, DETECTOR)).mode & 0o777).toBe(0o700);
    expect(() => statSync(`${fileOf(dir, 'acas')}.tmp`)).toThrow();
  });

  test('replaces a list of the same name and says what changed (7)', () => {
    // Assemble
    const dir = dataDir();
    write(dir, 'acas', [ASPIRIN, CAFFEINE]);
    writeFileSync(`${fileOf(dir, 'acas')}.tmp`, 'left by a crash');
    const before = statSync(fileOf(dir, 'acas')).ino;

    // Act
    const written = write(dir, 'acas', [ASPIRIN, IBUPROFEN]);

    // Assert: a new file renamed over the old one, never the old one rewritten in place.
    expect(written).toEqual({ keys: 2, added: 1, gone: 1 });
    expect(statSync(fileOf(dir, 'acas')).ino).not.toBe(before);
    expect(readDenylist(dir, DETECTOR).digests).toEqual(
      new Set([ASPIRIN, IBUPROFEN].map((block) => denylistDigest(KEY, block))),
    );
  });

  test('removes one list, keeping what another still holds (8)', () => {
    // Assemble
    const dir = dataDir();
    write(dir, 'acas', [ASPIRIN, CAFFEINE]);
    write(dir, 'legacy', [ASPIRIN, IBUPROFEN]);

    // Act
    const keys = removeList(dir, DETECTOR, 'legacy');

    // Assert
    expect(keys).toBe(2);
    expect(readDenylist(dir, DETECTOR).digests).toEqual(
      new Set([ASPIRIN, CAFFEINE].map((block) => denylistDigest(KEY, block))),
    );
  });

  test.each([
    [
      'write',
      (dir: string) => write(dir, '../x', [ASPIRIN]),
      'a list name is lowercase letters, digits and hyphens',
    ],
    ['remove', (dir: string) => removeList(dir, DETECTOR, 'Bad Name'), 'a list name is lowercase'],
    [
      'remove of an unknown list',
      (dir: string) => removeList(dir, DETECTOR, 'nope'),
      'no list named "nope"',
    ],
  ])('refuses a %s it cannot do (10)', (label, act, message) => {
    expect(() => act(dataDir())).toThrow(message);
  });
});
