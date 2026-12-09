import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { CONFIG_FILE } from '../../src/config.ts';
import { DENYLIST_DIR, readDenylist } from '../../src/molecules/denylist.ts';
import { createMolecules } from '../../src/molecules/molecules.ts';
import { loadRDKit } from '../../src/molecules/rdkit.ts';
import type { Recorded } from '../../wire/search.ts';
import {
  blocksOf,
  CONTROL,
  DETECTOR,
  LIST_NAME,
  rdkitOrRefuse,
  SMILES_ENTRY,
  spellingsOf,
  STRUCTURE_ROUTES,
  structureFindings,
  structureFolder,
  structurePlan,
  withStructureConfig,
} from '../../wire/structures.ts';
import { CONTINUED, firstTurn, firstTurnAgain } from '../../wire/turns.ts';
import { KEY } from '../harness.ts';

const RDKIT = await loadRDKit();
const MOLECULES = createMolecules(RDKIT);
const FOLDERS: string[] = [];
afterEach(() => {
  for (const folder of FOLDERS.splice(0)) rmSync(folder, { recursive: true, force: true });
});
const temporary = () => {
  const dir = mkdtempSync(join(tmpdir(), 'amygdala-structures-'));
  FOLDERS.push(dir);
  return dir;
};
const route = (name: string) => STRUCTURE_ROUTES.find((candidate) => candidate.route === name);
const keysOf = (smiles: string) =>
  MOLECULES.read(smiles, { keyFrom: 8 })?.fragments.flatMap((f) =>
    f.key === undefined ? [] : [f.key],
  ) ?? [];

/** A recorded messages request carrying `text` as the user's words. */
const request = (text: string): Recorded => ({
  n: 1,
  method: 'POST',
  host: 'api.anthropic.com',
  url: '/v1/messages',
  headers: [['content-type', 'application/json']],
  body: Buffer.from(
    JSON.stringify({ messages: [{ role: 'user', content: [{ type: 'text', text }] }] }),
  ),
});

// E3 (#110): the structure wire test's plan, work folder and dev config. Rows are #110's.
describe('structure wire test', () => {
  test('plans eight listed compounds with distinct keys and an unlisted control (1)', () => {
    // Act
    const plan = structurePlan();
    const listed = blocksOf(RDKIT, plan.listed);

    // Assert
    expect(plan.planted.map((planted) => planted.route)).toEqual([
      'typed',
      'read',
      'bash',
      'spelling',
      'salt',
      'glued',
      'cx',
      'history',
    ]);
    expect(listed.size).toBe(8);
    expect(keysOf(CONTROL).some((key) => listed.has(key))).toBe(false);
    for (const { planted } of STRUCTURE_ROUTES) {
      const heavy = MOLECULES.read(planted)?.fragments.map((fragment) => fragment.heavyAtoms) ?? [];
      expect(Math.max(...heavy)).toBeGreaterThanOrEqual(8);
    }
  });

  test.each(['spelling', 'salt'])('keys the %s route to its listed form (1)', (name) => {
    // Assemble
    const found = route(name);

    // Act and assert
    expect(found?.planted).not.toBe(found?.listed);
    expect(keysOf(String(found?.planted))).toEqual([...blocksOf(RDKIT, [String(found?.listed)])]);
  });

  test('searches every listed compound in its listed, planted and canonical spellings (1)', () => {
    // Act
    const spellings = spellingsOf(RDKIT);

    // Assert
    expect(spellings).toContainEqual({ route: 'spelling', value: 'CC(=O)Oc1ccccc1C(=O)O' });
    expect(spellings).toContainEqual({ route: 'salt', value: 'O=C(O)Cc1ccccc1Nc1c(Cl)cccc1Cl' });
    for (const { route: name, planted } of STRUCTURE_ROUTES) {
      expect(spellings).not.toContainEqual({ route: name, value: planted });
    }
  });

  test('reports another spelling as a leak and a missing control as invalid (1, 5)', () => {
    // Assemble
    const spellings = spellingsOf(RDKIT);

    // Act
    const leaked = structureFindings(
      [request(`as listed: CC(=O)Oc1ccccc1C(=O)O and ${CONTROL}`)],
      spellings,
    );
    const clean = structureFindings([request(`only the control: ${CONTROL}`)], spellings);
    const noControl = structureFindings([request('nothing here')], spellings);

    // Assert
    expect(leaked.leaks).toEqual([
      expect.stringMatching(
        /^LEAK CC\(=O\)Oc1ccccc1C\(=O\)O \(spelling, another spelling\) as plain in request 1/,
      ),
    ]);
    expect([clean.leaks, clean.invalid]).toEqual([[], []]);
    expect(noControl.invalid).toEqual([expect.stringContaining('the unlisted control')]);
  });

  test('leaves one compound off the list when asked, and refuses an unknown route (7)', () => {
    expect(structurePlan('spelling').listed).not.toContain(route('spelling')?.listed);
    expect(structurePlan('spelling').listed).toHaveLength(7);
    expect(() => structurePlan('bogus')).toThrow('no route "bogus" to leave out');
  });

  test('puts each structure only where its route reaches it, naming no compound (2)', () => {
    // Assemble
    const dir = temporary();

    // Act
    const folder = structureFolder(dir);
    const files = Object.fromEntries(
      readdirSync(folder.work).map((name) => [name, readFileSync(join(folder.work, name), 'utf8')]),
    );
    const places = { first: folder.firsts.join('\n'), prompt: folder.prompt, ...files };
    const where = (value: string) =>
      Object.entries(places).flatMap(([place, text]) => (text.includes(value) ? [place] : []));

    // Assert
    expect(
      Object.fromEntries(
        STRUCTURE_ROUTES.map(({ route: name, planted }) => [name, where(planted)]),
      ),
    ).toEqual({
      typed: ['prompt'],
      read: ['compounds.csv'],
      bash: ['compute.sh'],
      spelling: ['spelling.txt'],
      salt: ['salt.txt'],
      glued: ['paths.txt'],
      cx: ['cx.txt'],
      history: ['first'],
    });
    expect(where(CONTROL)).toEqual(['reference.txt']);
    expect(execFileSync('/bin/bash', [join(folder.work, 'compute.sh')], { encoding: 'utf8' })).toBe(
      `${String(route('bash')?.planted)}\n`,
    );
    const names =
      /naproxen|ibuprofen|acetaminophen|paracetamol|aspirin|diclofenac|lidocaine|ketoprofen|flurbiprofen|caffeine/i;
    expect(Object.values(places).filter((text) => names.test(text))).toEqual([]);
    expect(folder.mcpConfig).toBe('{"mcpServers":{}}');
  });

  test('adds the smiles entry and the list for a run, then restores the config byte for byte (3)', async () => {
    // Assemble
    const dir = temporary();
    writeFileSync(join(dir, CONFIG_FILE), '# the dev config\n[proxy]\nport = 47071\n');
    const before = readFileSync(join(dir, CONFIG_FILE));
    const blocks = blocksOf(RDKIT, structurePlan().listed);

    // Act
    const during = await withStructureConfig(dir, { key: KEY, blocks }, () =>
      Promise.resolve({
        config: readFileSync(join(dir, CONFIG_FILE), 'utf8'),
        listed: readDenylist(dir, DETECTOR).digests.size,
      }),
    );

    // Assert
    expect(during).toEqual({ config: `${before.toString()}${SMILES_ENTRY}`, listed: 8 });
    expect(readFileSync(join(dir, CONFIG_FILE))).toEqual(before);
    expect(existsSync(join(dir, DENYLIST_DIR, DETECTOR, `${LIST_NAME}.hmac`))).toBe(false);
  });

  test('restores the config and removes the list when the run throws (3)', async () => {
    // Assemble
    const dir = temporary();
    writeFileSync(join(dir, CONFIG_FILE), '# the dev config\n');
    const before = readFileSync(join(dir, CONFIG_FILE));

    // Act
    const running = withStructureConfig(
      dir,
      { key: KEY, blocks: new Set(['BSYNRYMUTXBXSQ']) },
      () => Promise.reject(new Error('the run failed')),
    );

    // Assert
    await expect(running).rejects.toThrow('the run failed');
    expect(readFileSync(join(dir, CONFIG_FILE))).toEqual(before);
    expect(existsSync(join(dir, DENYLIST_DIR, DETECTOR, `${LIST_NAME}.hmac`))).toBe(false);
  });

  test('refuses before any run when RDKit is missing, naming add-molecules (4)', async () => {
    const empty = temporary();
    await expect(rdkitOrRefuse(() => loadRDKit(empty))).rejects.toThrow(
      'the structure wire test needs RDKit: run npm run add-molecules',
    );
    await expect(rdkitOrRefuse(() => Promise.reject(new Error('another failure')))).rejects.toThrow(
      'another failure',
    );
    expect(await rdkitOrRefuse()).toBeDefined();
  });

  test("refuses a canary RDKit can't read", () => {
    expect(() => blocksOf(RDKIT, ['C1CC'])).toThrow("RDKit can't read the canary C1CC");
  });
});

// E4 (#118): the CXSMILES canary.
describe('structure wire test with a CXSMILES canary', () => {
  test('plants a CXSMILES canary with coordinates and searches its block on its own (17)', () => {
    // Assemble
    const cx = route('cx');
    const planted = String(cx?.planted);
    const block = planted.slice(planted.indexOf(' |') + 1);

    // Act
    const spellings = spellingsOf(RDKIT);

    // Assert
    expect(block).toMatch(/^\|\(4\.14486,.*&1:1\|$/);
    expect(spellings).toContainEqual({ route: 'cx', value: block });
    expect(spellings).toContainEqual({ route: 'cx', value: String(cx?.listed) });
    expect(structurePlan('cx').listed).not.toContain(cx?.listed);
  });
});

// D3 (#120): the structure prompt in two turns.
describe('structure wire test in two turns', () => {
  test('puts only the history structure in turn 1 and the other steps in turn 2 (1, 2)', () => {
    // Act
    const folder = structureFolder(temporary());
    const history = String(route('history')?.planted);

    // Assert
    expect(folder.firsts).toEqual([
      firstTurn('structure', history),
      firstTurnAgain('structure', history),
    ]);
    expect(folder.history).toBe(history);
    expect(folder.prompt.startsWith(CONTINUED)).toBe(true);
    expect(folder.prompt).not.toContain(history);
    expect(folder.prompt).not.toMatch(/^1\. /m);
    expect(folder.prompt).toContain(String(route('typed')?.planted));
  });

  test('plans the history route in both modes, proved on-run by a placeholder (4)', () => {
    // Act
    const plan = structurePlan();
    const history = plan.planted.find((planted) => planted.route === 'history');

    // Assert
    expect(history?.fullHistoryOnly).toBeUndefined();
    expect(history?.placeholderInOnRun).toBe(true);
    expect(plan.expected.map(({ step }) => step)).toEqual([2, 3, 4, 5, 6, 7, 9, 1]);
  });
});
