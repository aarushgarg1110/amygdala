import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { createMolecules, MoleculeError } from '../../src/molecules/molecules.ts';
import { loadRDKit } from '../../src/molecules/rdkit.ts';
import { counting } from './counting.ts';
import { ALIKE, APART, ASPIRIN, GOLDEN, HYDROXYZINE_PAMOATE, SODIUM_ASPIRINATE } from './public.ts';

const RDKIT = await loadRDKit();
const MOLECULES = createMolecules(RDKIT);
const ROOT = join(import.meta.dirname, '..', '..');
const UNPARSEABLE = 'CC(=O)Oc1ccccc1C(=O)O((';
const keysOf = (smiles: string, keyFrom = 1) =>
  MOLECULES.read(smiles, { keyFrom })?.fragments.map((fragment) => fragment.key);
const shareAKey = (a: string, b: string) => {
  const theirs = new Set(keysOf(b));
  return (keysOf(a) ?? []).some((key) => key !== undefined && theirs.has(key));
};

// E1a (#97): the Molecules adapter over RDKit. Rows are #97's.
describe('Molecules adapter', () => {
  test.each(GOLDEN)(
    'gives the InChIKey first block PubChem publishes for %s (5)',
    (label, smiles, keys) => {
      expect(keysOf(smiles)).toEqual(keys);
    },
  );

  test.each(ALIKE)('keys %s alike (6)', (label, a, b) => {
    expect(shareAKey(a, b)).toBe(true);
  });

  test.each(APART)('keys %s apart, the documented gap (6)', (label, a, b) => {
    expect(shareAKey(a, b)).toBe(false);
  });

  test('keys every fragment with enough heavy atoms, so a larger counterion cannot hide the drug (5, 8)', () => {
    // Act
    const pamoate = MOLECULES.read(HYDROXYZINE_PAMOATE, { keyFrom: 8 });
    const salt = MOLECULES.read(SODIUM_ASPIRINATE, { keyFrom: 8 });

    // Assert
    expect(pamoate?.fragments).toEqual([
      { heavyAtoms: 26, key: 'ZQDWXGKKHFNSQK' },
      { heavyAtoms: 29, key: 'WLJNZVDCPSBLRP' },
    ]);
    expect(salt?.fragments).toEqual([
      { heavyAtoms: 13, key: 'BSYNRYMUTXBXSQ' },
      { heavyAtoms: 1, key: undefined },
    ]);
  });

  test('gives no key to a structure InChI cannot describe (9)', () => {
    expect(MOLECULES.read('Cc1ccc(*)cc1C(=O)NC', { keyFrom: 1 })?.fragments).toEqual([
      { heavyAtoms: 12, key: undefined },
    ]);
  });

  test('computes no key unless asked (13)', () => {
    // Assemble
    const { rdkit, counts } = counting(RDKIT);

    // Act
    const molecule = createMolecules(rdkit).read(SODIUM_ASPIRINATE);

    // Assert
    expect(molecule?.fragments.map((fragment) => fragment.key)).toEqual([undefined, undefined]);
    expect(counts.inchi).toBe(0);
  });

  test('gives the canonical isomeric SMILES of the whole text', () => {
    expect(MOLECULES.read('OC(=O)c1ccccc1OC(C)=O')?.canonical).toBe(ASPIRIN);
    expect(MOLECULES.read('[Na+].CC(=O)Oc1ccccc1C(=O)[O-]')?.canonical).toBe(SODIUM_ASPIRINATE);
    expect(MOLECULES.read('C[C@H](N)C(=O)O')?.canonical).toBe('C[C@H](N)C(=O)O');
  });

  test.each(['C1CC', 'c1cccc1', 'hello((', `${ASPIRIN}.`])(
    'returns undefined for %s, which RDKit cannot parse (3)',
    (text) => {
      expect(MOLECULES.read(text)).toBeUndefined();
    },
  );

  test('counts heavy atoms without explicit hydrogens (3)', () => {
    expect(MOLECULES.read('[H]OC(=O)c1ccccc1OC(C)=O')?.fragments[0]?.heavyAtoms).toBe(13);
  });

  test.each([
    ['the parse', { getMol: true }],
    ['InChI', { inchi: true }],
    ['the InChIKey', { inchiKey: 'not an InChIKey' }],
  ])('throws a MoleculeError holding no part of the text when %s fails (11)', (label, faults) => {
    // Assemble
    const molecules = createMolecules(counting(RDKIT, faults).rdkit);

    // Act
    const read = () => molecules.read(SODIUM_ASPIRINATE, { keyFrom: 1 });

    // Assert
    expect(read).toThrow(MoleculeError);
    expect(read).toThrow(/^RDKit failed on a structure candidate$/);
  });

  test('frees every object RDKit returns, even when it throws (12)', () => {
    // Assemble
    const texts = [ASPIRIN, SODIUM_ASPIRINATE, HYDROXYZINE_PAMOATE, 'C1CC', 'not one', ''];
    const calm = counting(RDKIT);
    const failing = counting(RDKIT, { inchi: true });

    // Act
    for (let round = 0; round < 1000 / texts.length; round++) {
      for (const text of texts) {
        createMolecules(calm.rdkit).read(text, { keyFrom: 1 });
        try {
          createMolecules(failing.rdkit).read(text, { keyFrom: 1 });
        } catch {
          // Expected for every text RDKit parses: InChI was told to fail.
        }
      }
    }

    // Assert
    expect(calm.counts.getMol).toBeGreaterThanOrEqual(1000);
    expect([calm.counts.live, failing.counts.live]).toEqual([0, 0]);
  });

  test('turns RDKit logging off before reading anything (12)', () => {
    // Assemble
    const { rdkit, counts } = counting(RDKIT);

    // Act
    createMolecules(rdkit);

    // Assert
    expect(counts.disableLogging).toBe(1);
  });

  test('prints nothing for a failed parse, where RDKit with logging on prints the text (12)', () => {
    // Assemble: RDKit writes past process.stderr.write, so only a separate process can watch it.
    const failedParse = (through: 'rdkit' | 'adapter') =>
      spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          [
            "import { loadRDKit } from './src/molecules/rdkit.ts';",
            "import { createMolecules } from './src/molecules/molecules.ts';",
            'const rdkit = await loadRDKit();',
            'rdkit.enable_logging();',
            through === 'rdkit'
              ? `rdkit.get_mol('${UNPARSEABLE}');`
              : `createMolecules(rdkit).read('${UNPARSEABLE}');`,
          ].join('\n'),
        ],
        { cwd: ROOT, encoding: 'utf8' },
      );

    // Act
    const control = failedParse('rdkit');
    const adapter = failedParse('adapter');

    // Assert
    expect([control.status, control.stderr]).toEqual([0, expect.stringContaining(UNPARSEABLE)]);
    expect([adapter.status, adapter.stdout, adapter.stderr]).toEqual([0, '', '']);
  });
});
