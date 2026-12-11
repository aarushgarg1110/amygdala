import type { RDKitModule, RDKitMol } from './rdkit.ts';

/** One connected piece of a structure: the drug, or a counterion of its salt. */
export interface Fragment {
  readonly heavyAtoms: number;
  /** The first block of its standard InChIKey; undefined when not asked for or InChI can't describe it. */
  readonly key: string | undefined;
}

/** What RDKit read in a piece of text. */
export interface Molecule {
  /** RDKit's canonical isomeric SMILES of the whole text: what the placeholder is made from. */
  readonly canonical: string;
  readonly fragments: readonly Fragment[];
}

export interface ReadOptions {
  /** Key the fragments with at least this many heavy atoms; leave it out to key none. */
  readonly keyFrom?: number;
}

/** The only door to RDKit: callers never hold a molecule, so none can be left unfreed. */
export interface Molecules {
  /** The molecule `smiles` describes, or undefined when RDKit can't read it. */
  read(smiles: string, options?: ReadOptions): Molecule | undefined;
  /** The InChIKey first block of an InChI string, or undefined when RDKit gives none. */
  keyOfInchi(inchi: string): string | undefined;
}

/** RDKit failed on a piece of text. The message never holds the text, which may be confidential. */
export class MoleculeError extends Error {
  constructor(message = 'RDKit failed on a structure candidate') {
    super(message);
    this.name = 'MoleculeError';
  }
}

/** The InChIKey's first block, a hash of the connectivity without stereo, charge or mobile H. */
const KEY_CHARS = 14;
const INCHIKEY = /^[A-Z]{14}-[A-Z]{10}-[A-Z]$/;

export function createMolecules(rdkit: RDKitModule): Molecules {
  // With logging on, a failed parse prints the whole text to stderr, which is proxy.log under the
  // LaunchAgent (measured 12-08), so it is turned off before anything is read.
  rdkit.disable_logging();

  const keyOf = (mol: RDKitMol): string | undefined => {
    const inchi = mol.get_inchi();
    if (inchi === '') return undefined;
    const key = rdkit.get_inchikey_for_inchi(inchi);
    if (!INCHIKEY.test(key)) throw new MoleculeError();
    return key.slice(0, KEY_CHARS);
  };

  const fragmentOf = (mol: RDKitMol, keyFrom: number | undefined): Fragment => {
    const heavyAtoms = mol.get_num_atoms();
    const keyed = keyFrom !== undefined && heavyAtoms >= keyFrom;
    return { heavyAtoms, key: keyed ? keyOf(mol) : undefined };
  };

  const fragmentsOf = (mol: RDKitMol, keyFrom: number | undefined): Fragment[] => {
    const { molList } = mol.get_frags();
    try {
      const fragments: Fragment[] = [];
      while (!molList.at_end()) {
        const fragment = molList.next();
        try {
          fragments.push(fragmentOf(fragment, keyFrom));
        } finally {
          fragment.delete();
        }
      }
      return fragments;
    } finally {
      molList.delete();
    }
  };

  const readMol = (smiles: string, keyFrom: number | undefined): Molecule | undefined => {
    const mol = rdkit.get_mol(smiles);
    if (mol === null) return undefined;
    try {
      const canonical = mol.get_smiles();
      // A SMILES without a "." is its own only fragment, and get_frags (~40 µs) is skipped; a
      // molblock (it has line breaks) can hold several fragments without one (#105).
      const fragments =
        smiles.includes('.') || smiles.includes('\n')
          ? fragmentsOf(mol, keyFrom)
          : [fragmentOf(mol, keyFrom)];
      return { canonical, fragments };
    } finally {
      mol.delete();
    }
  };

  return {
    read(smiles, options = {}) {
      try {
        return readMol(smiles, options.keyFrom);
      } catch (error) {
        if (error instanceof MoleculeError) throw error;
        // RDKit's own error can quote the text, so neither its message nor the error is kept.
        throw new MoleculeError();
      }
    },
    keyOfInchi(inchi) {
      try {
        const key = rdkit.get_inchikey_for_inchi(inchi);
        if (key === '') return undefined;
        if (!INCHIKEY.test(key)) throw new MoleculeError();
        return key.slice(0, KEY_CHARS);
      } catch (error) {
        if (error instanceof MoleculeError) throw error;
        throw new MoleculeError();
      }
    },
  };
}
