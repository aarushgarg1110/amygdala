import { describe, expect, test } from 'vitest';
import { cxBlockEnd, MAX_CX_BLOCK_CHARS } from '../../src/molecules/cx.ts';
import { MoleculeError } from '../../src/molecules/molecules.ts';
import { ASPIRIN, ASPIRIN_COORDS, IBUPROFEN_CX, STEREO_IBUPROFEN } from './public.ts';

/** What cxBlockEnd takes after `structure` in `structure + after`, or undefined. */
function taken(after: string, structure = ASPIRIN): string | undefined {
  const text = structure + after;
  const end = cxBlockEnd(text, structure.length);
  return end === undefined ? undefined : text.slice(structure.length, end);
}

// E4 (#118): the CXSMILES block after a structure. Rows are #118's.
describe('CXSMILES block', () => {
  test('takes an enhanced stereo block (1)', () => {
    // Act
    const block = taken(
      `${IBUPROFEN_CX.slice(STEREO_IBUPROFEN.length)} is potent.`,
      STEREO_IBUPROFEN,
    );

    // Assert
    expect(block).toBe(' |&1:10|');
  });

  test('takes a coordinate block as RDKit writes it from a molfile (2)', () => {
    // Assemble
    const after = ASPIRIN_COORDS.slice(ASPIRIN.length);

    // Act and assert
    expect(taken(`${after}\nnext line`)).toBe(after);
  });

  test('takes a block with spaces inside (3)', () => {
    expect(taken(' |SgD:0,1,2:QUALIFIER:isomer 1::::|, then')).toBe(
      ' |SgD:0,1,2:QUALIFIER:isomer 1::::|',
    );
  });

  test("takes a block RDKit can't parse (4)", () => {
    expect(taken(' |THB:1:2:3.4:5.6|')).toBe(' |THB:1:2:3.4:5.6|');
  });

  test.each([' |@:3|', ' |@@:3,5|'])('takes a block that starts with @: %s (5)', (block) => {
    expect(taken(block)).toBe(block);
  });

  test('takes a block after a tab (6)', () => {
    expect(taken('\t|&1:3|\t12.5')).toBe('\t|&1:3|');
  });

  test.each([
    ['a Markdown row', ' | 3.2 |'],
    ['pipe-separated output', ' | IC50: 5 |'],
    ['an unclosed bar', ' |&1:3 and more'],
    ['an empty block', ' ||'],
    ['two spaces', '  |&1:3|'],
    ['no space', '|&1:3|'],
    ['a digit first', ' |1:3|'],
    ['nothing after', ''],
    ['a bar alone at the end', ' |'],
  ])('takes no block from %s (10, 11, 12)', (label, after) => {
    expect(taken(after)).toBeUndefined();
  });

  test.each([
    ['\\n', ' |&1:3\n|'],
    ['\\r', ' |&1:3\r|'],
  ])('takes no block that a %s interrupts (12)', (label, after) => {
    expect(taken(after)).toBeUndefined();
  });

  test('takes a block of exactly MAX_CX_BLOCK_CHARS and refuses one longer (13)', () => {
    // Assemble: the limit counts the block from its opening bar to its closing bar.
    const longest = `|a${'x'.repeat(MAX_CX_BLOCK_CHARS - 3)}|`;
    const tooLong = `|a${'x'.repeat(MAX_CX_BLOCK_CHARS - 2)}|`;

    // Act and assert
    expect(longest).toHaveLength(MAX_CX_BLOCK_CHARS);
    expect(taken(` ${longest}`)).toBe(` ${longest}`);
    expect(() => taken(` ${tooLong}`)).toThrow(MoleculeError);
  });

  test('ends the block at its closing bar, leaving glued text out (14)', () => {
    expect(taken(' |SgD:0,1:C:-1::::|jcExt:v:14:4')).toBe(' |SgD:0,1:C:-1::::|');
  });

  test('takes a block at the very end of the text', () => {
    expect(taken(' |r|')).toBe(' |r|');
  });
});
