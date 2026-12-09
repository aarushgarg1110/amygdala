import { MoleculeError } from './molecules.ts';

/** The longest CXSMILES block taken, bar to bar; a longer one blocks the request (#118). */
export const MAX_CX_BLOCK_CHARS = 4096;

// One space or tab after the structure, the opening bar, and a character every CXSMILES field
// starts with (ChemAxon's specification: a letter, "(", "$", "&", "^" or "@"; never a digit or a
// space, which keeps a Markdown cell or "| IC50: 5" out).
const OPENING = /[ \t]\|[A-Za-z($&^@]/y;
// A raw "|" inside a block is escaped (&#124;), so the next bar closes it; a line break first
// means the bar was never a block's.
const STOP = /[|\r\n]/g;

/**
 * Where the CXSMILES block written right after a structure ending at `end` ends, its closing bar
 * included; undefined when no block follows. Throws a MoleculeError for a block longer than
 * MAX_CX_BLOCK_CHARS.
 */
export function cxBlockEnd(text: string, end: number): number | undefined {
  OPENING.lastIndex = end;
  if (!OPENING.test(text)) return undefined;
  const opening = end + 1;
  STOP.lastIndex = opening + 1;
  const stop = STOP.exec(text);
  if (stop?.[0] !== '|') return undefined;
  const closed = stop.index + 1;
  if (closed - opening > MAX_CX_BLOCK_CHARS) {
    throw new MoleculeError(
      `a CXSMILES block is longer than ${String(MAX_CX_BLOCK_CHARS)} characters`,
    );
  }
  return closed;
}
