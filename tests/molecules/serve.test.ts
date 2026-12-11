import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { start } from '../../src/agent.ts';
import { CA_FILE } from '../../src/cert-store.ts';
import { CONFIG_FILE } from '../../src/config.ts';
import { loadKey } from '../../src/key.ts';
import { DENYLIST_DIR, writeList } from '../../src/molecules/denylist.ts';
import { loadRDKit, type RDKitModule } from '../../src/molecules/rdkit.ts';
import { formatStatus } from '../../src/run.ts';
import { queryStatus, serve } from '../../src/serve.ts';
import {
  CLEANUP,
  cleanup,
  dataFolder,
  type Folder,
  listening,
  modelRequest,
  reads,
  secureThrough,
  send,
} from '../harness.ts';
import { CAFFEINE, SODIUM_ASPIRINATE } from './public.ts';

afterEach(cleanup);

const OTHER_ASPIRIN = 'OC(=O)c1ccccc1OC(C)=O';
const ASPIRIN_KEY = 'BSYNRYMUTXBXSQ';
const IBUPROFEN_KEY = 'HEFNNWSXXWATRW';
const SMILES = (mode?: string) =>
  `\n[[detectors]]\nkind = "smiles"\nname = "structure"\nprefix = "MOL"\n${mode === undefined ? '' : `mode = "${mode}"\n`}`;

/** `folder` with a smiles detector in its config and, when given, `blocks` on its denylist. */
function withSmiles(folder: Folder, mode?: string, blocks?: readonly string[]) {
  appendFileSync(join(folder.dir, CONFIG_FILE), SMILES(mode));
  if (blocks !== undefined) {
    // The digests need the folder's key; that read is taken back out of the count.
    const key = loadKey(folder.dir, folder.store);
    folder.store.calls.length = 0;
    mkdirSync(join(folder.dir, DENYLIST_DIR, 'structure'), { recursive: true });
    if (blocks.length > 0) {
      const list = { key, blocks: new Set(blocks), rows: blocks.length };
      writeList(folder.dir, 'structure', 'test', list, new Date(), 'replace');
    }
  }
  return folder;
}

/** A loader that counts its calls before loading the real RDKit. */
function countingLoader() {
  const loads = { count: 0 };
  const load = async (): Promise<RDKitModule> => {
    loads.count += 1;
    return loadRDKit();
  };
  return { load, loads };
}

async function started(folder: Folder, loadRDKitWith?: () => Promise<RDKitModule>) {
  const running = await serve(folder.dir, {
    ...folder.deps,
    ...(loadRDKitWith === undefined ? {} : { loadRDKit: loadRDKitWith }),
  });
  CLEANUP.push(() => running.close());
  return running;
}

/** One model request mentioning `structure` through the running proxy. */
async function through(folder: Folder, structure: string) {
  const ca = readFileSync(join(folder.dir, CA_FILE), 'utf8');
  const secure = await secureThrough(folder.port, ca);
  const body = Buffer.from(JSON.stringify(modelRequest(structure)));
  await send(secure, { method: 'POST', path: '/v1/messages' }, body);
  return folder.up.seen.at(-1)?.body.toString() ?? '';
}

/** Expects serve to refuse with `message`, having read no key and left nothing listening. */
async function expectRefused(
  folder: Folder,
  message: RegExp,
  loadRDKitWith?: () => Promise<RDKitModule>,
) {
  await expect(started(folder, loadRDKitWith)).rejects.toThrow(message);
  expect([reads(folder.store), await listening(folder.port), existsSync(folder.socket)]).toEqual([
    0,
    false,
    false,
  ]);
}

const missing = () => {
  const empty = mkdtempSync(join(tmpdir(), 'amygdala-molecules-'));
  CLEANUP.push(() => {
    rmSync(empty, { recursive: true, force: true });
  });
  return loadRDKit(empty);
};

// E1b (#98): serve with a smiles detector. Rows are #98's.
describe('serve with a smiles detector', () => {
  test('never loads RDKit without a smiles detector (2)', async () => {
    // Assemble
    const folder = await dataFolder();
    const { load, loads } = countingLoader();

    // Act
    await started(folder, load);

    // Assert
    expect(loads.count).toBe(0);
    expect((await queryStatus(folder.dir))?.structures).toBeUndefined();
  });

  test('refuses to start without RDKit, naming add-molecules, before reading the key (3)', async () => {
    const folder = withSmiles(await dataFolder(), 'all');
    await expectRefused(
      folder,
      /^the smiles detector needs RDKit: run npm run add-molecules$/,
      missing,
    );
  });

  test.each([
    ['a code', Object.assign(new Error('no memory'), { code: 'ENOMEM' }), 'ENOMEM'],
    ['no code, its name', new TypeError('not a function'), 'TypeError'],
  ])('refuses to start when RDKit fails to load, with %s (4)', async (label, error, reason) => {
    // Assemble
    const folder = withSmiles(await dataFolder(), 'all');
    const failing = () => Promise.reject(error);

    // Act and assert
    await expectRefused(folder, new RegExp(`^RDKit failed to load \\(${reason}\\)$`), failing);
  });

  test.each([
    ['missing', undefined],
    ['empty', []],
  ])('refuses denylist mode when the denylist folder is %s (5)', async (label, blocks) => {
    const folder = withSmiles(await dataFolder(), undefined, blocks);
    await expectRefused(folder, /^no structures on the denylist: amygdala denylist add <file>$/);
  });

  test('tokenizes a listed structure in any spelling or salt and forwards an unlisted one (7)', async () => {
    // Assemble
    const folder = withSmiles(await dataFolder(), 'denylist', [ASPIRIN_KEY]);
    await started(folder);

    // Act
    const sent = [
      await through(folder, OTHER_ASPIRIN),
      await through(folder, SODIUM_ASPIRINATE),
      await through(folder, CAFFEINE),
    ];

    // Assert
    expect(sent[0]).not.toContain(OTHER_ASPIRIN);
    expect(sent[1]).not.toContain('C(=O)[O-]');
    expect([sent[0], sent[1]]).toEqual([
      expect.stringMatching(/MOL_[a-z2-7]{10}/),
      expect.stringMatching(/MOL_[a-z2-7]{10}/),
    ]);
    expect(sent[2]).toContain(CAFFEINE);
    expect(sent[2]).not.toMatch(/MOL_/);
    expect((await queryStatus(folder.dir))?.hits['smiles:structure']).toBeGreaterThan(0);
  });

  test('refuses to start with a list made with another key, naming it (#105, 9)', async () => {
    // Assemble
    const folder = withSmiles(await dataFolder(), 'denylist');
    const other = Uint8Array.from(Array(32).keys(), (i) => 255 - i);
    writeList(
      folder.dir,
      'structure',
      'old',
      { key: other, blocks: new Set([ASPIRIN_KEY]), rows: 1 },
      new Date(),
      'replace',
    );
    const file = join(folder.dir, DENYLIST_DIR, 'structure', 'old.hmac');

    // Act and assert
    await expect(started(folder)).rejects.toThrow(
      `${file} was made with another key: import it again`,
    );
    expect([await listening(folder.port), existsSync(folder.socket)]).toEqual([false, false]);
  });

  test('starts in all mode without a denylist (9)', async () => {
    // Assemble
    const folder = withSmiles(await dataFolder(), 'all');
    await started(folder);

    // Act
    const sent = await through(folder, CAFFEINE);

    // Assert
    expect(sent).not.toContain(CAFFEINE);
    expect((await queryStatus(folder.dir))?.structures).toEqual({ mode: 'all', denylist: 0 });
  });

  test('shows the mode and the denylist size in status (10)', async () => {
    // Assemble
    const folder = withSmiles(await dataFolder(), 'denylist', [ASPIRIN_KEY, IBUPROFEN_KEY]);
    await started(folder);

    // Act
    const status = await queryStatus(folder.dir);

    // Assert
    expect(status?.structures).toEqual({ mode: 'denylist', denylist: 2 });
    expect(status?.detectors).toEqual([
      'pattern:customer-id',
      'smiles:structure',
      'inchikey:structure',
      'inchi:structure',
      'builtin:own-key',
    ]);
    expect(status && formatStatus(status)).toContain('\nmolecules denylist mode: 2 listed\n');
    expect(
      status && formatStatus({ ...status, structures: { mode: 'all', denylist: 0 } }),
    ).toContain('\nmolecules all mode: every structure\n');
  });

  test.each([
    ['RDKit is missing', 'all', missing, /needs RDKit: run npm run add-molecules/],
    ['the denylist is empty', 'denylist', undefined, /no structures on the denylist/],
  ])('makes start refuse in the terminal when %s (3, 5)', async (label, mode, load, message) => {
    // Assemble
    const folder = withSmiles(await dataFolder(), mode);
    const calls: string[] = [];
    const home = mkdtempSync(join(tmpdir(), 'amygdala-home-'));
    CLEANUP.push(() => {
      rmSync(home, { recursive: true, force: true });
    });

    // Act
    const starting = start(folder.dir, {
      run: (command, args) => {
        calls.push(`${command} ${args.join(' ')}`);
        return { status: 0, stdout: '', stderr: '' };
      },
      uid: 501,
      home,
      node: process.execPath,
      entry: '/opt/amygdala/dist/cli.js',
      store: folder.store,
      tlsKeys: folder.deps.tlsKeys,
      ...(load === undefined ? {} : { loadRDKit: load }),
    });

    // Assert
    await expect(starting).rejects.toThrow(message);
    expect([calls, reads(folder.store)]).toEqual([[], 0]);
  });
});
