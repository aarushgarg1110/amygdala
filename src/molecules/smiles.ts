import type { Detector, Span } from '../engine/detector.ts';
import { candidatesIn, MIN_HEAVY_ATOMS } from './candidates.ts';
import { cxBlockEnd } from './cx.ts';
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
  /** Changes on every denylist reload, so the scanner drops what it cached before (#127). */
  readonly revision?: () => number;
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
    ...(options.revision === undefined ? {} : { revision: options.revision }),
    find(text: string): readonly Span[] {
      const spans: Span[] = [];
      let covered = 0;
      for (const readings of candidatesIn(text)) {
        for (const reading of readings) {
          // A run inside a block already covered is part of that placeholder (#118); the run's
          // first reading starts earliest, so this skips the whole run.
          if (reading.start < covered) break;
          const molecule = options.molecules.read(reading.smiles, read);
          if (molecule === undefined) continue;
          // The first reading RDKit can read decides, so a retry never claims a smaller piece.
          if (protects(molecule)) {
            const blockEnd = cxBlockEnd(text, reading.end);
            const end = blockEnd ?? reading.end;
            // A block's atom numbers follow its own spelling's atom order, so only the same
            // spelling may share its placeholder; one without a block keys on RDKit's form.
            const canonical =
              blockEnd === undefined ? molecule.canonical : text.slice(reading.start, end);
            spans.push({ start: reading.start, end, canonical });
            covered = end;
            break;
          }
          // In all mode, the first parseable reading decides; in denylist mode, keep trying
          // stripped readings (e.g. SMILES=..., **...**) in case a glued prefix/suffix hid a listed key.
          if (options.mode === 'all') break;
        }
      }
      return spans;
    },
  };
}
