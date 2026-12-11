import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { TokenMap } from '../../src/engine/token-map.ts';
import { restoreText, tokenizeText } from '../../src/engine/tokenize.ts';
import { MAX_CANDIDATE_CHARS } from '../../src/molecules/candidates.ts';
import { writeList } from '../../src/molecules/denylist.ts';
import {
  createInchiDetector,
  createInchiKeyDetector,
  INCHI_PREFIX,
  INCHIKEY_PREFIX,
} from '../../src/molecules/inchi.ts';
import { createMolecules, MoleculeError, type Molecules } from '../../src/molecules/molecules.ts';
import { prepareSmiles } from '../../src/molecules/prepare.ts';
import { loadRDKit } from '../../src/molecules/rdkit.ts';
import { counting } from './counting.ts';
import { ASPIRIN, IBUPROFEN } from './public.ts';

const RDKIT = await loadRDKit();
const KEY = new Uint8Array(32).fill(9);
const ASPIRIN_INCHI = 'InChI=1S/C9H8O4/c1-6(10)13-8-5-3-2-4-7(8)9(11)12/h2-5H,1H3,(H,11,12)';
const ASPIRIN_INCHIKEY = 'BSYNRYMUTXBXSQ-UHFFFAOYSA-N';
const ASPIRIN_BLOCK = ASPIRIN_INCHIKEY.slice(0, 14);
const IBUPROFEN_INCHI =
  'InChI=1S/C13H18O2/c1-9(2)8-11-4-6-12(7-5-11)10(3)13(14)15/h4-7,9-10H,8H2,1-3H3,(H,14,15)';
const IBUPROFEN_INCHIKEY = 'HEFNNWSXXWATRW-UHFFFAOYSA-N';

const DIRS: string[] = [];
afterEach(() => {
  for (const dir of DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('InChIKey detector', () => {
  test('should protect listed InChIKeys across plain, CSV, JSON, backticks, and Markdown stars with zero RDKit calls', () => {
    const map = new TokenMap(KEY);
    const detector = createInchiKeyDetector({
      name: 'structure',
      mode: 'denylist',
      listed: (block) => block === ASPIRIN_BLOCK,
    });
    const plain = tokenizeText(ASPIRIN_INCHIKEY, [detector], map).text;
    expect(plain).toMatch(new RegExp(`^${INCHIKEY_PREFIX}_[a-z2-7]{12}$`));

    const cases: readonly (readonly [string, string])[] = [
      [`id,${ASPIRIN_INCHIKEY},12.5`, `id,${plain},12.5`],
      [`{"key":"${ASPIRIN_INCHIKEY}"}`, `{"key":"${plain}"}`],
      [`\`${ASPIRIN_INCHIKEY}\``, `\`${plain}\``],
      [`**${ASPIRIN_INCHIKEY}**`, `**${plain}**`],
      [`*${ASPIRIN_INCHIKEY}*`, `*${plain}*`],
    ];
    for (const [input, expected] of cases) {
      expect(tokenizeText(input, [detector], map).text).toBe(expected);
      expect(restoreText(expected, map)).toBe(input);
    }
  });

  test('should leave unlisted InChIKeys untouched in denylist mode and protect all in all mode', () => {
    const map = new TokenMap(KEY);
    const denylist = createInchiKeyDetector({
      name: 'structure',
      mode: 'denylist',
      listed: (block) => block === ASPIRIN_BLOCK,
    });
    expect(tokenizeText(IBUPROFEN_INCHIKEY, [denylist], map).text).toBe(IBUPROFEN_INCHIKEY);

    const all = createInchiKeyDetector({
      name: 'structure',
      mode: 'all',
      listed: () => false,
    });
    const out = tokenizeText(IBUPROFEN_INCHIKEY, [all], map).text;
    expect(out).toMatch(/^INCHIKEY_[a-z2-7]{12}$/);
    expect(restoreText(out, map)).toBe(IBUPROFEN_INCHIKEY);
  });

  test('should ignore ordinary text and malformed hyphenated tokens', () => {
    const detector = createInchiKeyDetector({
      name: 'structure',
      mode: 'all',
      listed: () => true,
    });
    const text =
      'ordinary-hyphenated-x AAAAAAAAAAAAA-BBBBBBBBBB-C AAAAAAAAAAAAAA-BBBBBBBBBB-CC XBSYNRYMUTXBXSQ-UHFFFAOYSA-N BSYNRYMUTXBXSQ-UHFFFAOYSA-NX';
    expect(detector.find(text)).toEqual([]);
  });

  test('should respect denylist revision reloads', () => {
    let rev = 1;
    let allowed = false;
    const detector = createInchiKeyDetector({
      name: 'structure',
      mode: 'denylist',
      listed: () => allowed,
      revision: () => rev,
    });
    expect(detector.revision?.()).toBe(1);
    expect(detector.find(ASPIRIN_INCHIKEY)).toEqual([]);
    allowed = true;
    rev = 2;
    expect(detector.revision?.()).toBe(2);
    expect(detector.find(ASPIRIN_INCHIKEY)).toHaveLength(1);
  });
});

describe('InChI detector', () => {
  test('should protect listed InChI strings across plain, Markdown stars, parentheses, and trailing punctuation', () => {
    const map = new TokenMap(KEY);
    const molecules = createMolecules(RDKIT);
    const detector = createInchiDetector({
      name: 'structure',
      mode: 'denylist',
      molecules,
      listed: (block) => block === ASPIRIN_BLOCK,
    });
    const plain = tokenizeText(ASPIRIN_INCHI, [detector], map).text;
    expect(plain).toMatch(new RegExp(`^${INCHI_PREFIX}_[a-z2-7]{12}$`));

    const cases: readonly (readonly [string, string])[] = [
      [`See ${ASPIRIN_INCHI}.`, `See ${plain}.`],
      [`**${ASPIRIN_INCHI}**`, `**${plain}**`],
      [`(${ASPIRIN_INCHI}).`, `(${plain}).`],
      [`\`${ASPIRIN_INCHI}\``, `\`${plain}\``],
    ];
    for (const [input, expected] of cases) {
      expect(tokenizeText(input, [detector], map).text).toBe(expected);
      expect(restoreText(expected, map)).toBe(input);
    }
  });

  test('should leave unlisted InChI strings untouched in denylist mode and protect valid ones in all mode', () => {
    const map = new TokenMap(KEY);
    const molecules = createMolecules(RDKIT);
    const denylist = createInchiDetector({
      name: 'structure',
      mode: 'denylist',
      molecules,
      listed: (block) => block === ASPIRIN_BLOCK,
    });
    expect(tokenizeText(IBUPROFEN_INCHI, [denylist], map).text).toBe(IBUPROFEN_INCHI);

    const all = createInchiDetector({
      name: 'structure',
      mode: 'all',
      molecules,
      listed: () => false,
    });
    const out = tokenizeText(IBUPROFEN_INCHI, [all], map).text;
    expect(out).toMatch(/^INCHI_[a-z2-7]{12}$/);
    expect(restoreText(out, map)).toBe(IBUPROFEN_INCHI);
  });

  test('should ignore invalid InChI-like prose and throw MoleculeError when exceeding MAX_CANDIDATE_CHARS', () => {
    const molecules = createMolecules(RDKIT);
    const detector = createInchiDetector({
      name: 'structure',
      mode: 'all',
      molecules,
      listed: () => true,
    });
    expect(detector.find('InChI=1S/not-valid InChI=1S/Foo ordinary text')).toEqual([]);

    const tooLong = `InChI=1S/${'C'.repeat(MAX_CANDIDATE_CHARS)}`;
    expect(() => detector.find(tooLong)).toThrow(MoleculeError);

    // Covers molecules.keyOfInchi empty, malformed, and throwing branches.
    const emptyMols: Molecules = {
      read: () => undefined,
      keyOfInchi: () => undefined,
    };
    const emptyDetector = createInchiDetector({
      name: 'structure',
      mode: 'all',
      molecules: emptyMols,
      listed: () => true,
    });
    expect(emptyDetector.find(ASPIRIN_INCHI)).toEqual([]);

    const fakeEmpty = createMolecules({
      ...RDKIT,
      get_inchikey_for_inchi: () => '',
    });
    expect(fakeEmpty.keyOfInchi(ASPIRIN_INCHI)).toBeUndefined();

    const fakeBad = createMolecules({
      ...RDKIT,
      get_inchikey_for_inchi: () => 'NOT-A-KEY',
    });
    expect(() => fakeBad.keyOfInchi(ASPIRIN_INCHI)).toThrow(MoleculeError);

    const fakeThrow = createMolecules({
      ...RDKIT,
      get_inchikey_for_inchi: () => {
        throw new Error('wasm failure');
      },
    });
    expect(() => fakeThrow.keyOfInchi(ASPIRIN_INCHI)).toThrow(MoleculeError);
  });

  test('should round-trip SMILES, InChIKey, and InChI together with distinct prefixes via prepareSmiles', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'amygdala-inchi-'));
    DIRS.push(dir);
    writeList(
      dir,
      'structure',
      'test',
      { key: KEY, blocks: new Set([ASPIRIN_BLOCK]), rows: 1 },
      new Date('2026-12-10T00:00:00Z'),
      'replace',
    );
    const { rdkit } = counting(RDKIT);
    const prepared = await prepareSmiles(
      dir,
      { kind: 'smiles', name: 'structure', prefix: 'MOL', mode: 'denylist' },
      () => Promise.resolve(rdkit),
    );
    const detectors = prepared.detectors(KEY);
    expect(detectors.map((d) => d.name)).toEqual([
      'smiles:structure',
      'inchikey:structure',
      'inchi:structure',
    ]);

    const map = new TokenMap(KEY);
    const input = `SMILES=${ASPIRIN} InChIKey=${ASPIRIN_INCHIKEY} InChI=${ASPIRIN_INCHI} ctrl=${IBUPROFEN} ${IBUPROFEN_INCHIKEY}`;
    const result = tokenizeText(input, detectors, map);
    expect(result.text).toMatch(/SMILES=MOL_[a-z2-7]{12}/);
    expect(result.text).toMatch(/InChIKey=INCHIKEY_[a-z2-7]{12}/);
    expect(result.text).toMatch(/InChI=INCHI_[a-z2-7]{12}/);
    expect(result.text).toContain(`ctrl=${IBUPROFEN}`);
    expect(result.text).toContain(IBUPROFEN_INCHIKEY);
    expect(result.text).not.toContain(ASPIRIN);
    expect(result.text).not.toContain(ASPIRIN_INCHIKEY);
    expect(result.text).not.toContain(ASPIRIN_INCHI);
    expect(restoreText(result.text, map)).toBe(input);

    // Reload bumps revision across all companion detectors.
    const revBefore = detectors[1]?.revision?.();
    prepared.reload(KEY);
    expect(detectors[1]?.revision?.()).toBe((revBefore ?? 0) + 1);
  });
});
