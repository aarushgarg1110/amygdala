import { describe, expect, test } from 'vitest';
import {
  candidatesIn,
  MAX_CANDIDATE_CHARS,
  MIN_HEAVY_ATOMS,
} from '../../src/molecules/candidates.ts';
import { MoleculeError } from '../../src/molecules/molecules.ts';
import { ASPIRIN } from './public.ts';

const readings = (text: string) => candidatesIn(text).map((run) => run.map((r) => r.smiles));

// E1a (#97): where a structure might be written. Rows are #97's.
describe('structure candidates', () => {
  test('starts a candidate on an atom, so a leading ( or = falls off (1)', () => {
    // Act
    const [inParentheses] = candidatesIn(`a drug (${ASPIRIN}) was used`);
    const [afterBond] = candidatesIn(`=${ASPIRIN}`);

    // Assert
    expect(inParentheses?.[0]?.start).toBe('a drug ('.length);
    expect(inParentheses?.map((reading) => reading.smiles)).toEqual([`${ASPIRIN})`, ASPIRIN]);
    expect(afterBond?.[0]).toEqual({ start: 1, end: 1 + ASPIRIN.length, smiles: ASPIRIN });
  });

  test('ends a candidate on an atom, a ring digit or ), so a final . falls off (1)', () => {
    expect(readings(`We made ${ASPIRIN}.`)).toEqual([[ASPIRIN]]);
    expect(readings('CCCCc1ccccc1=')).toEqual([['CCCCc1ccccc1']]);
    expect(readings('C1CCCCCCC1-')).toEqual([['C1CCCCCCC1']]);
  });

  test('skips a run with fewer than MIN_HEAVY_ATOMS atom symbols (3, 4)', () => {
    expect(MIN_HEAVY_ATOMS).toBe(8);
    expect(readings('CCCCCCC CCO OCCO 2026-12-08 [x] ["Read"]')).toEqual([]);
    expect(readings('CCCCCCCC')).toEqual([['CCCCCCCC']]);
    expect(readings('[nH]1cccc1CCC')).toEqual([['[nH]1cccc1CCC']]);
  });

  test('offers the run, then without unbalanced ), then with \\\\ read as \\, then after a letters-only key (1)', () => {
    // Assemble: a key, an escaped "\" bond and a stray ")", all in one run.
    const text = String.raw`smiles=C/C=C\\c1ccc(Cl)cc1) next`;
    const at = 'smile'.length;

    // Act
    const [run] = candidatesIn(text);

    // Assert
    expect(run).toEqual([
      { start: at, end: at + 22, smiles: String.raw`s=C/C=C\\c1ccc(Cl)cc1)` },
      { start: at, end: at + 21, smiles: String.raw`s=C/C=C\\c1ccc(Cl)cc1` },
      { start: at, end: at + 22, smiles: String.raw`s=C/C=C\c1ccc(Cl)cc1)` },
      { start: at, end: at + 21, smiles: String.raw`s=C/C=C\c1ccc(Cl)cc1` },
      { start: at + 2, end: at + 22, smiles: String.raw`C/C=C\\c1ccc(Cl)cc1)` },
      { start: at + 2, end: at + 21, smiles: String.raw`C/C=C\\c1ccc(Cl)cc1` },
      { start: at + 2, end: at + 22, smiles: String.raw`C/C=C\c1ccc(Cl)cc1)` },
      { start: at + 2, end: at + 21, smiles: String.raw`C/C=C\c1ccc(Cl)cc1` },
    ]);
  });

  test('offers nothing after = or : when the part before it is not letters only (1)', () => {
    expect(readings('C1CC=CCCCCCCCCC')).toEqual([['C1CC=CCCCCCCCCC']]);
    expect(readings('CC(:CCCCCCCCC')).toEqual([['CC(:CCCCCCCCC']]);
  });

  test('offers nothing after a key that no structure follows (1)', () => {
    expect(readings('smiles==CCCCCCCCC')).toEqual([['s==CCCCCCCCC']]);
  });

  // #100: a word glued on by a dot, a hyphen or a slash. Rows are #100's.
  test('offers the whole run, then without the word in front, then without the word behind (5)', () => {
    // Act
    const [run] = candidatesIn(`lib/${ASPIRIN}.csv`);

    // Assert
    expect(run?.map((reading) => reading.smiles)).toEqual([
      `b/${ASPIRIN}.cs`,
      `${ASPIRIN}.cs`,
      `b/${ASPIRIN}`,
      ASPIRIN,
    ]);
    expect(run?.at(-1)).toEqual({ start: 4, end: 4 + ASPIRIN.length, smiles: ASPIRIN });
  });

  test('ends a reading on an atom again once the word behind is cut off (1)', () => {
    expect(readings(`${ASPIRIN}..csv`)).toEqual([[`${ASPIRIN}..cs`, ASPIRIN]]);
  });

  test.each(['C1CC-CCCCCCCCCC', 'C1CC=CCCCCCCCCC', 'CCCCCCCCC.C1CC'])(
    'offers no reading of the tail of %s (4)',
    (text) => {
      expect(readings(text)).toEqual([[text]]);
    },
  );

  test('checks a run of MAX_CANDIDATE_CHARS and throws on a longer one (10)', () => {
    // Assemble
    const longest = 'C'.repeat(MAX_CANDIDATE_CHARS);

    // Act and assert
    expect(MAX_CANDIDATE_CHARS).toBe(4096);
    expect(readings(longest)).toEqual([[longest]]);
    expect(() => candidatesIn(`${longest}C`)).toThrow(MoleculeError);
    expect(() => candidatesIn(`${longest}C`)).toThrow(/longer than 4096 characters/);
  });

  test('should put star-stripped readings first for Markdown-starred SMILES and after for single-end R-groups', () => {
    const [bold] = candidatesIn(`**${ASPIRIN}**`);
    expect(bold?.[0]).toEqual({ start: 2, end: 2 + ASPIRIN.length, smiles: ASPIRIN });
    expect(bold?.map((r) => r.smiles)).toContain(`**${ASPIRIN}**`);

    const [italic] = candidatesIn(`*${ASPIRIN}*`);
    expect(italic?.[0]).toEqual({ start: 1, end: 1 + ASPIRIN.length, smiles: ASPIRIN });

    const [trailingBold] = candidatesIn(`${ASPIRIN}**`);
    expect(trailingBold?.[0]).toEqual({ start: 0, end: ASPIRIN.length, smiles: ASPIRIN });

    const [parenBold] = candidatesIn(`**(${ASPIRIN})**`);
    expect(parenBold?.map((r) => r.smiles)).toContain(ASPIRIN);

    const [singleEnd] = candidatesIn(`*${ASPIRIN}`);
    expect(singleEnd?.[0]?.smiles).toBe(`*${ASPIRIN}`);
    expect(singleEnd?.[1]).toEqual({ start: 1, end: 1 + ASPIRIN.length, smiles: ASPIRIN });

    // Only stars yields no stripped core and still stays below MIN_HEAVY_ATOMS when short, or skips cleanly.
    expect(readings('********')).toEqual([['********']]);
  });
});
