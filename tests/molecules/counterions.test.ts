import { describe, expect, test } from 'vitest';
import { COUNTERIONS } from '../../src/molecules/counterions.ts';
import { createMolecules } from '../../src/molecules/molecules.ts';
import { loadRDKit } from '../../src/molecules/rdkit.ts';
import { COUNTERION_SMILES } from './public.ts';

const MOLECULES = createMolecules(await loadRDKit());

// E2a (#105): the counterions an import skips beside a drug (decision 40).
describe('counterions', () => {
  test.each(COUNTERION_SMILES)(
    "holds %s under the key RDKit gives PubChem's SMILES (4)",
    (name, smiles, block) => {
      expect(
        MOLECULES.read(smiles, { keyFrom: 1 })?.fragments.map((fragment) => fragment.key),
      ).toEqual([block]);
      expect(COUNTERIONS.has(block)).toBe(true);
    },
  );

  test('holds nothing else', () => {
    expect(new Set(COUNTERIONS.keys())).toEqual(
      new Set(COUNTERION_SMILES.map(([, , block]) => block)),
    );
  });
});
