import { describe, test } from 'vitest';

// E4 (#118): the CXSMILES block after a structure. Rows are #118's.
describe('CXSMILES block', () => {
  test.todo('takes an enhanced stereo block (1)');
  test.todo('takes a coordinate block as RDKit writes it from a molfile (2)');
  test.todo('takes a block with spaces inside (3)');
  test.todo("takes a block RDKit can't parse (4)");
  test.todo('takes a block that starts with @ (5)');
  test.todo('takes a block after a tab (6)');
  test.todo(
    'takes no block from a Markdown row, pipe-separated output, an unclosed bar, an empty block or two spaces (10, 11, 12)',
  );
  test.todo('takes no block that a line break interrupts, \\r included (12)');
  test.todo('takes a block of exactly MAX_CX_BLOCK_CHARS and refuses one longer (13)');
  test.todo('ends the block at its closing bar, leaving glued text out (14)');
  test.todo('takes a block at the very end of the text');
});
