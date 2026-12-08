import type { RDKitModule, RDKitMol, RDKitMolList } from '../../src/molecules/rdkit.ts';

export interface Counts {
  /** Molecules and fragment lists handed out and not yet deleted. */
  live: number;
  getMol: number;
  inchi: number;
  disableLogging: number;
}

/** What to break, to see how the adapter copes. Every thrown message quotes the text. */
export interface Faults {
  readonly getMol?: boolean;
  readonly inchi?: boolean;
  readonly inchiKey?: string;
}

/** `rdkit` behind a wrapper that counts what it hands out and can be made to fail. */
export function counting(rdkit: RDKitModule, faults: Faults = {}) {
  const counts: Counts = { live: 0, getMol: 0, inchi: 0, disableLogging: 0 };
  const list = (inner: RDKitMolList): RDKitMolList => {
    counts.live += 1;
    return {
      at_end: () => inner.at_end(),
      next: () => mol(inner.next()),
      delete: () => {
        counts.live -= 1;
        inner.delete();
      },
    };
  };
  const mol = (inner: RDKitMol): RDKitMol => {
    counts.live += 1;
    return {
      get_num_atoms: () => inner.get_num_atoms(),
      get_smiles: () => inner.get_smiles(),
      get_inchi: () => {
        counts.inchi += 1;
        if (faults.inchi === true) throw new Error(`InChI failed on ${inner.get_smiles()}`);
        return inner.get_inchi();
      },
      get_frags: () => ({ molList: list(inner.get_frags().molList) }),
      delete: () => {
        counts.live -= 1;
        inner.delete();
      },
    };
  };
  const wrapped: RDKitModule = {
    get_mol: (smiles) => {
      counts.getMol += 1;
      if (faults.getMol === true) throw new Error(`could not parse ${smiles}`);
      const inner = rdkit.get_mol(smiles);
      return inner === null ? null : mol(inner);
    },
    get_inchikey_for_inchi: (inchi) => faults.inchiKey ?? rdkit.get_inchikey_for_inchi(inchi),
    enable_logging: () => {
      rdkit.enable_logging();
    },
    disable_logging: () => {
      counts.disableLogging += 1;
      rdkit.disable_logging();
    },
  };
  return { rdkit: wrapped, counts };
}
