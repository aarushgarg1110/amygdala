import type { Detector, Span } from '../engine/detector.ts';
import { candidatesIn, MIN_HEAVY_ATOMS } from './candidates.ts';
import type { Molecule, Molecules } from './molecules.ts';

/** `all`: every structure is protected. `denylist`: only listed ones (the default, decision 39). */
export const SMILES_MODES = ['denylist', 'all'] as const;
export type SmilesMode = (typeof SMILES_MODES)[number];
export const DEFAULT_SMILES_MODE: SmilesMode = 'denylist';

/** A `kind = "smiles"` entry of the config. At most one; it needs RDKit (decision 38). */
export interface SmilesConfig {
  readonly kind: 'smiles';
  readonly name: string;
  readonly prefix: string;
  readonly mode: SmilesMode;
}

export interface SmilesOptions {
  readonly name: string;
  readonly prefix: string;
  readonly mode: SmilesMode;
  readonly molecules: Molecules;
  /** Whether a key (an InChIKey first block) is on the denylist; only asked in `denylist` mode. */
  readonly listed: (key: string) => boolean;
}

/** Finds structures written as SMILES; which ones it protects depends on the mode. */
export function createSmilesDetector(options: SmilesOptions): Detector {
  const read = options.mode === 'denylist' ? { keyFrom: MIN_HEAVY_ATOMS } : {};

  const protects = (molecule: Molecule): boolean => {
    // Every large fragment counts, not only the largest: a salt's counterion can outweigh its drug.
    const large = molecule.fragments.filter((fragment) => fragment.heavyAtoms >= MIN_HEAVY_ATOMS);
    if (large.length === 0) return false;
    if (options.mode === 'all') return true;
    return large.some((fragment) => fragment.key !== undefined && options.listed(fragment.key));
  };

  return {
    name: `smiles:${options.name}`,
    prefix: options.prefix,
    find(text: string): readonly Span[] {
      const spans: Span[] = [];
      for (const readings of candidatesIn(text)) {
        for (const reading of readings) {
          const molecule = options.molecules.read(reading.smiles, read);
          if (molecule === undefined) continue;
          // The first reading RDKit can read decides, so a retry never claims a smaller piece.
          if (protects(molecule)) {
            spans.push({ start: reading.start, end: reading.end, canonical: molecule.canonical });
          }
          break;
        }
      }
      return spans;
    },
  };
}
