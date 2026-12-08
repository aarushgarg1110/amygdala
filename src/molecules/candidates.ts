import { MoleculeError } from './molecules.ts';

/** Fewer heavy atoms than this is ordinary text: every valid word-like string R2 tried had 7 or fewer. */
export const MIN_HEAVY_ATOMS = 8;
/** The longest run checked; a longer one blocks the request rather than leave unchecked. */
export const MAX_CANDIDATE_CHARS = 4096;

// An atom: a bracket atom, a two-letter halogen, an organic-subset or aromatic atom, or a wildcard.
const ATOM = String.raw`(?:\[[^\[\]\s]{1,24}\]|Cl|Br|[BCNOPSFIbcnops*])`;
// Inside a run: atoms, bonds, ring closures (digits and %nn), branches and fragment dots.
const BODY = String.raw`(?:${ATOM}|[0-9%=#$:/\\().\-])`;
// A SMILES can't end on a bond, a dot or an open branch, so those fall off the end.
const END = String.raw`(?:${ATOM}|[0-9)])`;
const RUN = String.raw`${ATOM}(?:${BODY}*${END})?`;
const RUNS = new RegExp(RUN, 'g');
const RUN_AT_START = new RegExp(`^${RUN}`);
const ATOMS = new RegExp(ATOM, 'g');
// A key in front of a value, as in smiles=... or smiles:...; letters only, so a bond inside a
// structure is never taken for one.
const KEY = /^[A-Za-z]+[=:]/;

/** One way to read a run: the text RDKit is given, and the part of the input a match replaces. */
export interface Reading {
  readonly start: number;
  readonly end: number;
  readonly smiles: string;
}

const atomsIn = (text: string) => [...text.matchAll(ATOMS)].length;

const depth = (text: string) => {
  let open = 0;
  for (const char of text) open += char === '(' ? 1 : char === ')' ? -1 : 0;
  return open;
};

const withoutUnbalancedClose = (reading: Reading): Reading => {
  let { smiles } = reading;
  while (depth(smiles) < 0 && smiles.endsWith(')')) smiles = smiles.slice(0, -1);
  return { start: reading.start, end: reading.start + smiles.length, smiles };
};

const afterKey = (reading: Reading): Reading | undefined => {
  const key = KEY.exec(reading.smiles)?.[0];
  if (key === undefined) return undefined;
  const value = RUN_AT_START.exec(reading.smiles.slice(key.length))?.[0];
  if (value === undefined) return undefined;
  const start = reading.start + key.length;
  return { start, end: start + value.length, smiles: value };
};

// JSON and Python write a structure's "\" bond as "\\"; RDKit is given the unescaped text, while
// the match still covers the escaped text as it stands.
const unescaped = (reading: Reading): Reading | undefined =>
  reading.smiles.includes('\\\\')
    ? { ...reading, smiles: reading.smiles.replaceAll('\\\\', '\\') }
    : undefined;

/** The readings of one run, in the order to try them: as found, then each retry (#97). */
function readingsOf(found: Reading): Reading[] {
  const plain = [found, withoutUnbalancedClose(found)];
  const keyed = plain.map(afterKey).filter((reading) => reading !== undefined);
  const ordered = [...plain, ...plain.map(unescaped), ...keyed, ...keyed.map(unescaped)].filter(
    (reading): reading is Reading =>
      reading !== undefined && atomsIn(reading.smiles) >= MIN_HEAVY_ATOMS,
  );
  const seen = new Set<string>();
  return ordered.filter((reading) => {
    const id = `${String(reading.start)} ${String(reading.end)} ${reading.smiles}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/**
 * Every run of `text` that could be a structure, each as its readings in the order to try them.
 * A run with too few atom symbols to reach MIN_HEAVY_ATOMS is never offered, so ordinary text
 * costs no RDKit call.
 */
export function candidatesIn(text: string): Reading[][] {
  const runs: Reading[][] = [];
  for (const match of text.matchAll(RUNS)) {
    const run = match[0];
    if (atomsIn(run) < MIN_HEAVY_ATOMS) continue;
    if (run.length > MAX_CANDIDATE_CHARS) {
      throw new MoleculeError(
        `a structure candidate is longer than ${String(MAX_CANDIDATE_CHARS)} characters`,
      );
    }
    // The run itself is always its first reading: it has enough atom symbols.
    runs.push(readingsOf({ start: match.index, end: match.index + run.length, smiles: run }));
  }
  return runs;
}
