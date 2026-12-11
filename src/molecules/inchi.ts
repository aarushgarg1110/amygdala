import type { Detector, Span } from '../engine/detector.ts';
import { MAX_CANDIDATE_CHARS } from './candidates.ts';
import { MoleculeError, type Molecules } from './molecules.ts';
import type { SmilesMode } from './smiles.ts';

/** Placeholder prefixes for InChIKey and InChI strings so models never confuse them with SMILES (#165). */
export const INCHIKEY_PREFIX = 'INCHIKEY';
export const INCHI_PREFIX = 'INCHI';

const KEY_BLOCK_CHARS = 14;
const INCHIKEY_RUN = /(?<![A-Za-z0-9])[A-Z]{14}-[A-Z]{10}-[A-Z](?![A-Za-z0-9])/g;
const INCHI_RUN = /InChI=1S?\/[^\s"'<>`\\|\]}*]+/g;
// Standard InChI starts with a capital-letter formula and carries at least one lowercase layer (/c, /h, ...).
const VALID_INCHI = /^InChI=1S?\/[A-Z][A-Za-z0-9.]*(?:\/[a-z][^/\s"'<>`\\|\]}*]*)+$/;
const TRAILING_PUNCT = /[.,;:!?]+$/;

export interface InchiKeyOptions {
  readonly name: string;
  readonly mode: SmilesMode;
  readonly listed: (key: string) => boolean;
  readonly revision?: () => number;
}

export interface InchiOptions extends InchiKeyOptions {
  readonly molecules: Molecules;
}

const parenDepth = (text: string): number => {
  let open = 0;
  for (const char of text) open += char === '(' ? 1 : char === ')' ? -1 : 0;
  return open;
};

/** Removes trailing sentence punctuation and unbalanced ")" while keeping balanced layers like (H,11,12). */
function trimInchi(raw: string): string {
  let text = raw.replace(TRAILING_PUNCT, '');
  while (parenDepth(text) < 0 && text.endsWith(')')) {
    text = text.slice(0, -1).replace(TRAILING_PUNCT, '');
  }
  return text;
}

/** Finds standard 27-character InChIKeys, reusing the existing inchikey14 denylist with zero RDKit calls (#165). */
export function createInchiKeyDetector(options: InchiKeyOptions): Detector {
  return {
    name: `inchikey:${options.name}`,
    prefix: INCHIKEY_PREFIX,
    ...(options.revision === undefined ? {} : { revision: options.revision }),
    find(text: string): readonly Span[] {
      const spans: Span[] = [];
      for (const match of text.matchAll(INCHIKEY_RUN)) {
        const value = match[0];
        if (options.mode === 'denylist' && !options.listed(value.slice(0, KEY_BLOCK_CHARS))) {
          continue;
        }
        spans.push({ start: match.index, end: match.index + value.length, canonical: value });
      }
      return spans;
    },
  };
}

/** Finds standard InChI strings (`InChI=1S/...` or `InChI=1/...`) and checks them against the same denylist (#165). */
export function createInchiDetector(options: InchiOptions): Detector {
  return {
    name: `inchi:${options.name}`,
    prefix: INCHI_PREFIX,
    ...(options.revision === undefined ? {} : { revision: options.revision }),
    find(text: string): readonly Span[] {
      const spans: Span[] = [];
      for (const match of text.matchAll(INCHI_RUN)) {
        const raw = match[0];
        if (raw.length > MAX_CANDIDATE_CHARS) {
          throw new MoleculeError(
            `an InChI candidate is longer than ${String(MAX_CANDIDATE_CHARS)} characters`,
          );
        }
        const inchi = trimInchi(raw);
        if (!VALID_INCHI.test(inchi)) continue;
        const key = options.molecules.keyOfInchi(inchi);
        if (key === undefined) continue;
        if (options.mode === 'denylist' && !options.listed(key)) continue;
        spans.push({ start: match.index, end: match.index + inchi.length, canonical: inchi });
      }
      return spans;
    },
  };
}
