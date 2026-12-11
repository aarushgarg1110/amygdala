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
// A word glued in front: a key (smiles=, smiles:) or a word joined by a dot, hyphen or slash
// (lib/...); letters only, so a bond inside a structure is never taken for one (#100).
const KEY = /^[A-Za-z]+[=:./\\-]/;
// A word glued behind by a dot, hyphen or slash (.csv, -based, /out); letters only, so a real
// fragment such as .[Na+] or .c1ccccc1 is never cut off (#100).
const TAIL = /[./\\-][A-Za-z]+$/;
// What END leaves off: bonds, dots, an open branch, a ring-closure "%" without its digits.
const NOT_AN_END = /[-=#$:/\\.(%]+$/;
// Markdown emphasis stars at the edge of a candidate: ** on either side, or matching *...* on both.
const MARKDOWN_STARS = /^\*{2,}|\*{2,}$|^\*.*\*$/;
const EDGE_STARS = /^\*+|\*+$/;
const LEADING_NON_ATOM = /^[^A-Za-z[*]+/;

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

const withoutTail = (reading: Reading): Reading | undefined => {
  const tail = TAIL.exec(reading.smiles);
  if (tail === null) return undefined;
  // What is left starts on the run's first atom; only its end may need trimming again.
  const value = reading.smiles.slice(0, tail.index).replace(NOT_AN_END, '');
  return { start: reading.start, end: reading.start + value.length, smiles: value };
};

const withoutEdgeStars = (reading: Reading): Reading | undefined => {
  if (!EDGE_STARS.test(reading.smiles)) return undefined;
  const leadStars = /^\*+/.exec(reading.smiles)?.[0].length ?? 0;
  const afterStars = reading.smiles.slice(leadStars);
  const leadJunk = LEADING_NON_ATOM.exec(afterStars)?.[0].length ?? 0;
  const start = reading.start + leadStars + leadJunk;
  const value = afterStars.slice(leadJunk).replace(/\*+$/, '').replace(NOT_AN_END, '');
  if (value.length === 0) return undefined;
  return { start, end: start + value.length, smiles: value };
};

/** A reading as it is, without an unbalanced ")", and each of those with "\\" read as "\". */
const variantsOf = (base: Reading | undefined): (Reading | undefined)[] => {
  if (base === undefined) return [];
  const closed = withoutUnbalancedClose(base);
  return [base, closed, unescaped(base), unescaped(closed)];
};

const expandBase = (base: Reading): (Reading | undefined)[] => {
  const front = afterKey(base);
  return [
    ...variantsOf(base),
    ...variantsOf(front),
    ...variantsOf(withoutTail(base)),
    ...variantsOf(front && withoutTail(front)),
  ];
};

/**
 * The readings of one run, in the order to try them (#97, #100): the whole run, then without a
 * word in front, then without a word behind, each with the ")" and "\\" retries. When a run has
 * Markdown-like edge stars (** on either side or * on both), the star-stripped core comes first so
 * Markdown formatting stays intact and shares the plain placeholder; single-end * tries full first.
 */
function readingsOf(found: Reading): Reading[] {
  const stripped = withoutEdgeStars(found);
  const bases =
    stripped === undefined
      ? [found]
      : MARKDOWN_STARS.test(found.smiles)
        ? [stripped, found]
        : [found, stripped];
  const ordered = bases
    .flatMap(expandBase)
    .filter(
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
