import { describe, test } from 'vitest';

// E1a (#97): where a structure might be written. Rows are #97's.
describe('structure candidates', () => {
  test.skip('starts a candidate on an atom, so a leading ( or = falls off (1)', () => undefined);
  test.skip('ends a candidate on an atom, a ring digit or ), so a final . falls off (1)', () =>
    undefined);
  test.skip('skips a run with fewer than MIN_HEAVY_ATOMS atom symbols (3, 4)', () => undefined);
  test.skip('offers the run, then without unbalanced ), then with \\\\ read as \\, then after a letters-only key (1)', () =>
    undefined);
  test.skip('offers nothing after = or : when the part before it is not letters only (1)', () =>
    undefined);
  test.skip('checks a run of MAX_CANDIDATE_CHARS and throws on a longer one (10)', () => undefined);
});
