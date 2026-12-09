import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { CONFIG_FILE } from '../../src/config.ts';
import { loadKey } from '../../src/key.ts';
import { DENYLIST_DIR, readDenylist, writeList } from '../../src/molecules/denylist.ts';
import { prepareSmiles } from '../../src/molecules/prepare.ts';
import { loadRDKit } from '../../src/molecules/rdkit.ts';
import { rowsOf } from '../../src/molecules/rows.ts';
import { main, type MainDeps } from '../../src/run.ts';
import { cleanup, CLEANUP, dataFolder, type Folder, mainDeps } from '../harness.ts';
import { counting } from './counting.ts';
import {
  ASPIRIN,
  ASPIRIN_SPELLINGS,
  CAFFEINE,
  HYDROXYZINE,
  HYDROXYZINE_PAMOATE,
  IBUPROFEN,
  SODIUM_ASPIRINATE,
} from './public.ts';

afterEach(cleanup);

const RDKIT = await loadRDKit();
const SMILES_ENTRY = '\n[[detectors]]\nkind = "smiles"\nname = "structure"\nprefix = "MOL"\n';
const FOUR = [ASPIRIN, SODIUM_ASPIRINATE, String(ASPIRIN_SPELLINGS[1]), CAFFEINE];
const PAMOIC_ACID = String(HYDROXYZINE_PAMOATE.split('.')[1]);
const BENZOIC_ACID = 'OC(=O)c1ccccc1';

/** A data folder with a smiles detector, and how to run `amygdala denylist …` in it. */
async function folderWithSmiles(extra: Partial<MainDeps> = {}) {
  const folder = await dataFolder();
  appendFileSync(join(folder.dir, CONFIG_FILE), SMILES_ENTRY);
  const deps = { ...mainDeps(folder), ...extra };
  const denylist = (...args: string[]) => main(['denylist', ...args], deps);
  const input = (name: string, content: string) => {
    const file = join(folder.dir, name);
    writeFileSync(file, content);
    return file;
  };
  return { folder, denylist, input };
}

const listFile = (folder: Folder, name: string) =>
  join(folder.dir, DENYLIST_DIR, 'structure', `${name}.hmac`);
const digestsOf = (folder: Folder) => readDenylist(folder.dir, 'structure').digests;

/** What the folder's denylist makes of `text`: the spans a running proxy would replace. */
async function protectedIn(folder: Folder, texts: readonly string[]) {
  const prepared = await prepareSmiles(folder.dir, {
    kind: 'smiles',
    name: 'structure',
    prefix: 'MOL',
    mode: 'denylist',
  });
  const detector = prepared.detector(loadKey(folder.dir, folder.store));
  return texts.map((text) => detector.find(text).length > 0);
}

const molblock = (smiles: string) => {
  const mol = RDKIT.get_mol(smiles) as unknown as { get_molblock(): string; delete(): void };
  try {
    return mol.get_molblock();
  } finally {
    mol.delete();
  }
};

// E2a (#105): denylist add, list and remove. Rows are #105's.
describe('denylist add, list and remove', () => {
  test('lists every form of a compound under one key from a .smi file (1)', async () => {
    // Assemble
    const { folder, denylist, input } = await folderWithSmiles();
    const file = input(
      'compounds.smi',
      `# public molecules\n${FOUR.map((s, i) => `${s} ID-${String(i)}`).join('\n')}\n`,
    );

    // Act
    const outcome = await denylist('add', file);

    // Assert
    expect(outcome).toEqual({
      exitCode: 0,
      stdout: expect.stringContaining('compounds: 2 keys from 4 rows (+2 new)') as unknown,
      stderr: '',
    });
    expect(
      await protectedIn(folder, [
        String(ASPIRIN_SPELLINGS[2]),
        SODIUM_ASPIRINATE,
        CAFFEINE,
        IBUPROFEN,
      ]),
    ).toEqual([true, true, true, false]);
  });

  test.each([
    [
      'CSV with an auto-detected column and a quoted comma',
      'in.csv',
      [],
      `id,"name, full",Canonical_Smiles\n${FOUR.map((s, i) => `${String(i)},"a ""b"", c",${s}`).join('\n')}\n`,
    ],
    ['TSV', 'in.tsv', [], `id\tsmiles\n${FOUR.map((s, i) => `${String(i)}\t${s}`).join('\n')}\n`],
    [
      'SDF with a data field',
      'in.sdf',
      [],
      FOUR.map((s) => `${molblock(s)}>  <ID>\nX\n\n$$$$\n`).join(''),
    ],
    [
      'stdin with --format',
      '-',
      ['--format', 'csv', '--name', 'piped'],
      `smiles\n${FOUR.join('\n')}`,
    ],
  ])('gives the same keys from %s (2)', async (label, name, options, content) => {
    // Assemble
    const { folder, denylist, input } = await folderWithSmiles({
      readStdin: () => Promise.resolve(content),
    });
    await denylist('add', input('reference.smi', FOUR.join('\n')));
    const reference = digestsOf(folder);
    rmSync(listFile(folder, 'reference'));

    // Act
    const outcome = await denylist('add', name === '-' ? '-' : input(name, content), ...options);

    // Assert
    expect(outcome.stdout).toContain('2 keys from 4 rows');
    expect(digestsOf(folder)).toEqual(reference);
  });

  test('keys only the drug of a salt in an SDF record with no "." (whole-number coordinates) (2)', async () => {
    // Assemble: a V3000 record as tools that write whole-number coordinates make it.
    const { folder, denylist, input } = await folderWithSmiles();
    const mol = RDKIT.get_mol(SODIUM_ASPIRINATE) as unknown as {
      get_v3Kmolblock(): string;
      delete(): void;
    };
    const record = mol
      .get_v3Kmolblock()
      .replace(/-?\d+\.\d+/g, (x) => String(Math.round(Number(x))));
    mol.delete();

    // Act
    const outcome = await denylist('add', input('whole.sdf', `${record}$$$$\n`));

    // Assert
    expect(record).not.toContain('.');
    expect(outcome.stdout).toContain('whole: 1 key from 1 row');
    expect(await protectedIn(folder, [ASPIRIN])).toEqual([true]);
  });

  test('splits SDF records on the $$$$ line only, so an empty title line survives (2)', () => {
    // Act
    const { rows, unit } = rowsOf(`${molblock(ASPIRIN)}$$$$\n${molblock(CAFFEINE)}$$$$`, 'sdf');

    // Assert
    expect(unit).toBe('record');
    expect(rows.map((row) => [row.at, row.text.split('\n')[0]])).toEqual([
      [1, ''],
      [2, ''],
    ]);
  });

  test.each([
    [
      'no smiles column',
      'id,structure\n1,X\n',
      [],
      /no column named smiles: name one with --column/,
    ],
    ['two smiles columns', 'smiles,canonical_smiles\nX,Y\n', [], /more than one smiles column/],
    [
      'a --column the header lacks',
      'id,smiles\n1,X\n',
      ['--column', 'nope'],
      /no column "nope" in the header/,
    ],
    ['an unclosed quote', 'smiles\n"CCO\n', [], /line 2: a quoted cell never ends/],
  ])('refuses a CSV with %s (3)', async (label, content, options, message) => {
    const { denylist, input } = await folderWithSmiles();
    const outcome = await denylist('add', input('in.csv', content), ...options);
    expect([outcome.exitCode, outcome.stderr]).toEqual([1, expect.stringMatching(message)]);
  });

  test('reads the column --column names (3)', async () => {
    const { denylist, input } = await folderWithSmiles();
    const outcome = await denylist(
      'add',
      input('in.csv', `id,structure\n1,${ASPIRIN}\n`),
      '--column',
      'Structure',
    );
    expect(outcome.stdout).toContain('1 key from 1 row');
  });

  test('skips a counterion beside the drug but keeps it on its own (4)', async () => {
    // Assemble
    const { folder, denylist, input } = await folderWithSmiles();

    // Act
    const salt = await denylist('add', input('salt.smi', HYDROXYZINE_PAMOATE));
    const alone = await denylist('add', input('alone.smi', BENZOIC_ACID));

    // Assert
    expect(salt.stdout).toContain('salt: 1 key from 1 row');
    expect(salt.stdout).toContain('1 counterion skipped');
    expect(alone.stdout).toContain('alone: 1 key from 1 row');
    expect(await protectedIn(folder, [HYDROXYZINE, PAMOIC_ACID, BENZOIC_ACID])).toEqual([
      true,
      false,
      true,
    ]);
  });

  test('refuses rows it cannot protect, naming their lines but never their content (5)', async () => {
    // Assemble
    const { folder, denylist, input } = await folderWithSmiles();
    const bad = ['C1CCCCCCCC', 'Cc1ccc(*)cc1C(=O)NC', 'CCO'];
    const file = input('mixed.smi', [ASPIRIN, ...bad].join('\n'));

    // Act
    const outcome = await denylist('add', file);

    // Assert
    expect(outcome.exitCode).toBe(1);
    expect(outcome.stderr).toBe(
      [
        "amygdala denylist: 3 of 4 rows can't be protected, nothing written:",
        "  RDKit can't read: line 2",
        '  no InChIKey (e.g. a * atom): line 3',
        '  fewer than 8 heavy atoms: line 4',
        'fix them, or add --skip-bad to import the other 1',
        '',
      ].join('\n'),
    );
    expect(existsSync(listFile(folder, 'mixed'))).toBe(false);
  });

  test('refuses a row RDKit throws on, like one it cannot read (5)', async () => {
    // Assemble: RDKit made to throw on every parse.
    const { denylist, input } = await folderWithSmiles({
      loadRDKit: async () => counting(await loadRDKit(), { getMol: true }).rdkit,
    });

    // Act
    const outcome = await denylist('add', input('a.smi', ASPIRIN));

    // Assert
    expect([outcome.exitCode, outcome.stderr]).toEqual([
      1,
      expect.stringContaining("RDKit can't read: line 1"),
    ]);
    expect(outcome.stderr).not.toContain(ASPIRIN);
  });

  test('lists 20 row numbers per reason and counts the rest (5)', async () => {
    const { denylist, input } = await folderWithSmiles();
    const outcome = await denylist(
      'add',
      input('bad.smi', Array.from({ length: 25 }, () => 'C1CCCCCCCC').join('\n')),
    );
    expect(outcome.stderr).toContain(
      `RDKit can't read: lines ${Array.from({ length: 20 }, (row, i) => String(i + 1)).join(', ')} and 5 more`,
    );
  });

  test('imports the other rows with --skip-bad and still reports the refused ones (5)', async () => {
    // Assemble
    const { folder, denylist, input } = await folderWithSmiles();
    const file = input('mixed.csv', `smiles,id\n${ASPIRIN},1\nC1CCCCCCCC,2\n,3\n`);

    // Act
    const outcome = await denylist('add', file, '--skip-bad');

    // Assert
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain('mixed: 1 key from 3 rows');
    expect(outcome.stdout).toContain(
      "2 rows not imported (--skip-bad):\n    RDKit can't read: lines 3, 4",
    );
    expect(digestsOf(folder).size).toBe(1);
  });

  test.each([
    ['an empty input', '', []],
    ['only bad rows', 'C1CCCCCCCC\nCCO\n', ['--skip-bad']],
  ])(
    'leaves an existing list unchanged on %s with --replace (6)',
    async (label, content, options) => {
      // Assemble
      const { folder, denylist, input } = await folderWithSmiles();
      await denylist('add', input('acas.smi', ASPIRIN));
      const before = readFileSync(listFile(folder, 'acas'));

      // Act
      const outcome = await denylist('add', input('acas.smi', content), ...options, '--replace');

      // Assert
      expect([outcome.exitCode, outcome.stderr]).toEqual([
        1,
        'amygdala denylist: no structures to import: nothing written, any list "acas" unchanged\n',
      ]);
      expect(readFileSync(listFile(folder, 'acas'))).toEqual(before);
    },
  );

  test('replaces a list on re-import with --replace and reports what changed (7)', async () => {
    // Assemble
    const { denylist, input } = await folderWithSmiles();
    await denylist('add', input('first.smi', `${ASPIRIN}\n${CAFFEINE}`), '--name', 'acas');

    // Act
    const outcome = await denylist(
      'add',
      input('second.smi', `${ASPIRIN}\n${IBUPROFEN}`),
      '--name',
      'acas',
      '--replace',
    );

    // Assert
    expect(outcome.stdout).toContain('acas: 2 keys from 2 rows (+1 new, -1 gone)');
  });

  test('keeps a compound another list still holds when one list is removed (8)', async () => {
    // Assemble
    const { folder, denylist, input } = await folderWithSmiles();
    await denylist('add', input('acas.smi', `${ASPIRIN}\n${CAFFEINE}`));
    await denylist('add', input('legacy.smi', `${ASPIRIN}\n${IBUPROFEN}\n${HYDROXYZINE}`));

    // Act
    const listed = await denylist('list');
    const removed = await denylist('remove', 'legacy');

    // Assert
    expect(listed.stdout).toMatch(
      /^structure {2}acas {4}2 keys from 2 rows, added \d{4}-\d\d-\d\d\nstructure {2}legacy {2}3 keys from 3 rows, added .*\n4 unique keys\n$/,
    );
    expect(removed.stdout).toContain('removed legacy (3 keys)');
    expect(await protectedIn(folder, [ASPIRIN, CAFFEINE, IBUPROFEN])).toEqual([true, true, false]);
  });

  test('reads stdin as smi, named stdin, and dates the list with the clock it is given', async () => {
    // Assemble
    const { denylist } = await folderWithSmiles({
      readStdin: () => Promise.resolve(ASPIRIN),
      now: () => new Date('2026-01-02T03:04:05.000Z'),
    });

    // Act
    const added = await denylist('add', '-');
    const listed = await denylist('list');

    // Assert
    expect(added.stdout).toContain('stdin: 1 key from 1 row');
    expect(listed.stdout).toContain('stdin  1 key from 1 row, added 2026-01-02');
  });

  test('reads a Windows CSV with a blank line and a short row', async () => {
    // Assemble
    const { denylist, input } = await folderWithSmiles();
    const file = input('win.csv', `id,smiles\r\n1,${ASPIRIN}\r\n\r\n2\r\n`);

    // Act
    const outcome = await denylist('add', file, '--skip-bad');

    // Assert
    expect(outcome.stdout).toContain('win: 1 key from 2 rows');
    expect(outcome.stdout).toContain("RDKit can't read: line 4");
  });

  test('refuses an empty CSV as having nothing to import', async () => {
    const { denylist, input } = await folderWithSmiles();
    const outcome = await denylist('add', input('empty.csv', ''));
    expect(outcome.stderr).toContain('no structures to import');
  });

  test('lets an error that is no refusal crash, as a bug', async () => {
    const { denylist } = await folderWithSmiles({
      readStdin: () => Promise.reject(new Error('a bug')),
    });
    await expect(denylist('add', '-')).rejects.toThrow('a bug');
  });

  test('says how to start when there are no lists', async () => {
    const { denylist } = await folderWithSmiles();
    expect((await denylist('list')).stdout).toBe('no lists: amygdala denylist add <file>\n');
  });

  test('names a list after its file', async () => {
    const { denylist, input } = await folderWithSmiles();
    const outcome = await denylist('add', input('ACAS export 2026.smi', ASPIRIN));
    expect(outcome.stdout).toContain('acas-export-2026: 1 key');
  });

  test.each([
    [
      '--name ../x',
      (d: Run, file: string) => d('add', file, '--name', '../x'),
      'a list name is lowercase letters, digits and hyphens',
    ],
    ['remove of an unknown name', (d: Run) => d('remove', 'nope'), 'no list named "nope"'],
    ['a missing file', (d: Run) => d('add', '/no/such/file.smi'), 'ENOENT'],
  ])('refuses %s with its reason (10)', async (label, act, message) => {
    const { denylist, input } = await folderWithSmiles();
    const outcome = await act(denylist, input('a.smi', ASPIRIN));
    expect([outcome.exitCode, outcome.stderr]).toEqual([1, expect.stringContaining(message)]);
  });

  test('refuses without a smiles detector, and without RDKit (10)', async () => {
    // Assemble
    const plain = await dataFolder();
    const file = join(plain.dir, 'a.smi');
    writeFileSync(file, ASPIRIN);
    const empty = mkdtempSync(join(tmpdir(), 'amygdala-molecules-'));
    CLEANUP.push(() => {
      rmSync(empty, { recursive: true, force: true });
    });
    const { denylist, input } = await folderWithSmiles({ loadRDKit: () => loadRDKit(empty) });

    // Act
    const without = await main(['denylist', 'list'], mainDeps(plain));
    const noRDKit = await denylist('add', input('a.smi', ASPIRIN));

    // Assert
    expect(without.stderr).toBe(
      'amygdala denylist: no smiles detector in the config: add one to config.toml\n',
    );
    expect(noRDKit.stderr).toContain('the smiles detector needs RDKit: run npm run add-molecules');
  });

  test.each([
    [['add'], 'name a file, or - for stdin'],
    [['add', 'a.smi', 'b.smi'], 'unknown option "b.smi"'],
    [['add', 'a.smi', '--bogus'], 'unknown option "--bogus"'],
    [['add', 'a.smi', '--name'], '--name needs a value'],
    [['add', 'a.xyz'], "can't tell the format: add --format smi|csv|tsv|sdf"],
    [['add', 'a.smi', '--format', 'pdf'], "can't tell the format"],
    [['list', 'extra'], 'unknown option "extra"'],
    [['remove'], 'name the list to remove'],
    [['remove', 'a', 'b'], 'unknown option "b"'],
    [['bogus'], 'add, list or remove'],
    [[], 'add, list or remove'],
  ])('refuses the usage denylist %j (10)', async (args, message) => {
    const { denylist } = await folderWithSmiles();
    const outcome = await denylist(...args);
    expect([outcome.exitCode, outcome.stderr]).toEqual([2, expect.stringContaining(message)]);
  });

  test('stores only hashes, in a private file and folder (11)', async () => {
    // Assemble
    const { folder, denylist, input } = await folderWithSmiles();
    await denylist('add', input('acas.smi', [...FOUR, HYDROXYZINE_PAMOATE].join('\n')));

    // Act
    const stored = readFileSync(listFile(folder, 'acas'), 'utf8');

    // Assert
    for (const secret of [
      ...FOUR,
      HYDROXYZINE,
      'BSYNRYMUTXBXSQ',
      'RYYVLZVUVIJVGH',
      'ZQDWXGKKHFNSQK',
    ]) {
      expect(stored).not.toContain(secret);
    }
    expect(statSync(listFile(folder, 'acas')).mode & 0o777).toBe(0o600);
    expect(statSync(join(folder.dir, DENYLIST_DIR, 'structure')).mode & 0o777).toBe(0o700);
  });
});

type Run = (...args: string[]) => ReturnType<typeof main>;

// E7 (#126): add to an existing list by default; --replace swaps it. Rows are #126's.
describe('denylist add appends by default', () => {
  test('adds keys to an existing list and removes none (1)', async () => {
    // Assemble
    const { folder, denylist, input } = await folderWithSmiles();
    await denylist('add', input('first.smi', `${ASPIRIN}\n${CAFFEINE}`), '--name', 'reg');

    // Act: tonight's rows hold one new compound and not the old ones.
    const outcome = await denylist('add', input('tonight.smi', IBUPROFEN), '--name', 'reg');

    // Assert
    expect(outcome.stdout).toContain('reg: 3 keys from 1 row (+1 new)');
    expect(await protectedIn(folder, [ASPIRIN, CAFFEINE, IBUPROFEN])).toEqual([true, true, true]);
    expect(readFileSync(listFile(folder, 'reg'), 'utf8')).toMatch(/ rows=3 keys=3 /);
  });

  test('rewrites nothing when the rows are already listed (2)', async () => {
    // Assemble
    const { folder, denylist, input } = await folderWithSmiles();
    await denylist('add', input('first.smi', ASPIRIN), '--name', 'reg');
    const before = readFileSync(listFile(folder, 'reg'));

    // Act: another spelling of the same compound.
    const outcome = await denylist(
      'add',
      input('again.smi', String(ASPIRIN_SPELLINGS[1])),
      '--name',
      'reg',
    );

    // Assert: same bytes, header date included.
    expect(outcome.stdout).toContain('reg: 1 key from 1 row (+0 new)');
    expect(readFileSync(listFile(folder, 'reg'))).toEqual(before);
  });

  test('swaps the whole list with --replace and reports what went (3)', async () => {
    // Assemble
    const { folder, denylist, input } = await folderWithSmiles();
    await denylist('add', input('first.smi', `${ASPIRIN}\n${CAFFEINE}`), '--name', 'reg');

    // Act
    const outcome = await denylist(
      'add',
      input('full.smi', IBUPROFEN),
      '--name',
      'reg',
      '--replace',
    );

    // Assert
    expect(outcome.stdout).toContain('reg: 1 key from 1 row (+1 new, -2 gone)');
    expect(await protectedIn(folder, [ASPIRIN, CAFFEINE, IBUPROFEN])).toEqual([false, false, true]);
  });

  test('creates a list that does not exist (4)', async () => {
    const { folder, denylist, input } = await folderWithSmiles();
    const outcome = await denylist('add', input('first.smi', ASPIRIN), '--name', 'fresh');
    expect([outcome.exitCode, existsSync(listFile(folder, 'fresh'))]).toEqual([0, true]);
  });

  test('refuses to add to a list made with another key, pointing at --replace (5)', async () => {
    // Assemble: a list another key made, under the same name.
    const { folder, denylist, input } = await folderWithSmiles();
    const other = Uint8Array.from(Array(32).keys(), (i) => 255 - i);
    writeList(
      folder.dir,
      'structure',
      'reg',
      { key: other, blocks: new Set(['RYYVLZVUVIJVGH']), rows: 1 },
      new Date(),
      'replace',
    );
    const before = readFileSync(listFile(folder, 'reg'));

    // Act
    const added = await denylist('add', input('tonight.smi', ASPIRIN), '--name', 'reg');
    const replaced = await denylist(
      'add',
      input('full.smi', ASPIRIN),
      '--name',
      'reg',
      '--replace',
    );

    // Assert
    expect(added.exitCode).toBe(1);
    expect(added.stderr).toContain('was made with another key: import it with --replace');
    expect(added.stderr).not.toContain(ASPIRIN);
    expect(replaced.exitCode).toBe(0);
    expect(readFileSync(listFile(folder, 'reg'))).not.toEqual(before);
  });

  test('keeps the list for empty input, and refuses empty input with --replace or no list (6)', async () => {
    // Assemble
    const { folder, denylist, input } = await folderWithSmiles();
    await denylist('add', input('first.smi', ASPIRIN), '--name', 'reg');
    const before = readFileSync(listFile(folder, 'reg'));

    // Act: a night with nothing new, then the same with --replace, then into no list.
    const appended = await denylist('add', input('empty.smi', ''), '--name', 'reg');
    const replaced = await denylist('add', input('empty.smi', ''), '--name', 'reg', '--replace');
    const missing = await denylist('add', input('empty.smi', ''), '--name', 'none');

    // Assert
    expect([appended.exitCode, appended.stdout]).toEqual([
      0,
      expect.stringContaining('reg: 1 key from 0 rows (+0 new)'),
    ]);
    expect([replaced.exitCode, missing.exitCode]).toEqual([1, 1]);
    expect(readFileSync(listFile(folder, 'reg'))).toEqual(before);
    expect(existsSync(listFile(folder, 'none'))).toBe(false);
  });

  test('documents append as the default and --replace in --help (9)', async () => {
    const folder = await dataFolder();
    const { stdout } = await main(['--help'], mainDeps(folder));
    expect(stdout).toContain('[--replace]   adds to list N; --replace swaps the whole list');
  });
});
