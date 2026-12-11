import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { TokenMap } from '../../src/engine/token-map.ts';
import { restoreText, tokenizeText } from '../../src/engine/tokenize.ts';
import { VALUE_CHARS } from '../../src/engine/placeholder.ts';
import { MAX_CX_BLOCK_CHARS } from '../../src/molecules/cx.ts';
import { keysOf } from '../../src/molecules/import.ts';
import { createMolecules } from '../../src/molecules/molecules.ts';
import { loadMolecules } from '../../src/molecules/prepare.ts';
import { loadRDKit, type RDKitModule } from '../../src/molecules/rdkit.ts';
import { createSmilesDetector, type SmilesOptions } from '../../src/molecules/smiles.ts';
import { createScrubber, type Decision } from '../../src/scrub.ts';
import {
  call,
  cleanup,
  KEY,
  localForwarder,
  modelRequest,
  proxyWith,
  upstream,
} from '../harness.ts';
import { counting } from './counting.ts';
import {
  ACETAMINOPHEN_SPELLINGS,
  ASPIRIN,
  ASPIRIN_COORDS,
  ASPIRIN_SPELLINGS,
  CAFFEINE,
  CAFFEINE_SPELLINGS,
  HYDROXYZINE_PAMOATE,
  IBUPROFEN,
  IBUPROFEN_CX,
  R_IBUPROFEN,
  S_IBUPROFEN,
  SODIUM_ASPIRINATE,
  STEREO_IBUPROFEN,
} from './public.ts';

afterEach(cleanup);

const RDKIT = await loadRDKit();
const ROOT = join(import.meta.dirname, '..', '..');
const never = () => {
  throw new Error('the denylist was asked in all mode');
};

/** A smiles detector over the real RDKit, counted; `all` mode unless `options` says otherwise. */
function detector(options: Partial<SmilesOptions> = {}) {
  const { rdkit, counts } = counting(RDKIT);
  const smiles = createSmilesDetector({
    name: 'structure',
    prefix: 'MOL',
    mode: 'all',
    molecules: createMolecules(rdkit),
    listed: never,
    ...options,
  });
  return { smiles, counts };
}

/** The text of every span the detector finds in `text`. */
const found = (text: string, options: Partial<SmilesOptions> = {}) =>
  detector(options)
    .smiles.find(text)
    .map((span) => text.slice(span.start, span.end));

const TRANS = 'C/C=C/c1ccc(Cl)cc1';
const ESCAPED = JSON.stringify({ s: String.raw`C/C=C\c1ccc(Cl)cc1` });
const SETTINGS: readonly (readonly [string, string, readonly string[]])[] = [
  ['bare', ASPIRIN, [ASPIRIN]],
  ['a sentence', `The compound ${ASPIRIN} is potent.`, [ASPIRIN]],
  ["a sentence's end", `We made ${ASPIRIN}.`, [ASPIRIN]],
  ['parentheses', `a drug (${ASPIRIN}) was used`, [ASPIRIN]],
  ['CSV', `id,smiles,ic50\nCUST-0001,${ASPIRIN},12.5`, [ASPIRIN]],
  ['TSV', `CUST-0001\t${ASPIRIN}\t12.5`, [ASPIRIN]],
  ['JSON', `{"smiles": "${ASPIRIN}", "n": 1}`, [ASPIRIN]],
  ['Python', `mol = Chem.MolFromSmiles('${ASPIRIN}')`, [ASPIRIN]],
  ['a Markdown table row', `| CUST-0001 | ${ASPIRIN} | 12.5 |`, [ASPIRIN]],
  ['key=value', `smiles=${ASPIRIN}`, [ASPIRIN]],
  ['key:value', `smiles:${ASPIRIN}`, [ASPIRIN]],
  ['a raw URL query', `https://x.test/q?smiles=${ASPIRIN}&n=1`, [ASPIRIN]],
  ['backticks', `run \`${ASPIRIN}\` now`, [ASPIRIN]],
  ['an HTML cell', `<td>${ASPIRIN}</td>`, [ASPIRIN]],
  ['a Bash echo piped on', `echo "${ASPIRIN}" | wc -c`, [ASPIRIN]],
  ['a following comma', `${ASPIRIN}, which binds`, [ASPIRIN]],
  ['two joined by a semicolon', `${ASPIRIN};${CAFFEINE}`, [ASPIRIN, CAFFEINE]],
  ['a salt', `the salt ${SODIUM_ASPIRINATE} dissolves`, [SODIUM_ASPIRINATE]],
  ['/ stereo', TRANS, [TRANS]],
  ['a JSON-escaped \\', ESCAPED, [String.raw`C/C=C\\c1ccc(Cl)cc1`]],
  ['a %10 ring', 'C%10CCCCC%10c1ccccc1', ['C%10CCCCC%10c1ccccc1']],
  ['bracket stereo', 'C[C@@H](N)C(=O)Nc1ccccc1', ['C[C@@H](N)C(=O)Nc1ccccc1']],
  ['a * atom', 'Cc1ccc(*)cc1C(=O)NC', ['Cc1ccc(*)cc1C(=O)NC']],
];

/** amygdala's own source and lockfile: ordinary code, prose and hashes, holding no structure. */
function ordinaryText(): string {
  const sources = readdirSync(join(ROOT, 'src'), { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.ts'))
    .map((path) => readFileSync(join(ROOT, 'src', path), 'utf8'));
  return [...sources, readFileSync(join(ROOT, 'package-lock.json'), 'utf8')].join('\n');
}

/** `text` as a regular expression matching it literally. */
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const placeholders = (text: string, map: TokenMap) =>
  tokenizeText(text, [detector().smiles], map).text.match(/MOL_[a-z2-7]{12}/g) ?? [];
/** The part of a placeholder every spelling of one compound shares (#121). */
const startOf = (placeholder: string) => placeholder.slice(0, 'MOL_'.length + VALUE_CHARS);

// E1a (#97): the smiles detector. Rows are #97's.
describe('smiles detector', () => {
  test.each(SETTINGS)('finds the structure, exactly, in %s (1)', (label, text, structures) => {
    expect(found(text)).toEqual(structures);
  });

  // #100: a word glued on by a dot, a hyphen or a slash. Rows are #100's.
  test.each(['/data/A.csv', 'A.smi', 'A-based compounds', 'A-containing', 'A/out'])(
    'finds the structure, exactly, with a word behind it: %s (1)',
    (setting) => {
      expect(found(setting.replace('A', ASPIRIN))).toEqual([ASPIRIN]);
    },
  );

  test.each(['abs.A', 'nbs-A', 'lib/A'])(
    'finds the structure, exactly, with a word in front of it: %s (2)',
    (setting) => {
      expect(found(setting.replace('A', ASPIRIN))).toEqual([ASPIRIN]);
    },
  );

  test('reads a mixture whose last fragment is letters only whole (3)', () => {
    expect(found('CCCCCCCC.CCN')).toEqual(['CCCCCCCC.CCN']);
  });

  test('misses a percent-encoded structure, a documented limit (2)', () => {
    expect(found(`https://x.test/q?smiles=${encodeURIComponent(ASPIRIN)}&n=1`)).toEqual([]);
  });

  test.each([
    'CC',
    'CO',
    'CCO',
    'OCCO',
    'SCN',
    'ClC',
    'CCCCCCC',
    'CCCC.CCCC',
    '[H]C([H])([H])C([H])([H])[H]',
  ])('treats %s as text (3)', (text) => {
    expect(found(text)).toEqual([]);
  });

  test('claims a run once, with the first reading RDKit can read (1)', () => {
    // "C=" also looks like a key, but the whole run reads first.
    expect(found('C=CCCCCCCCC')).toEqual(['C=CCCCCCCCC']);
  });

  test('treats octane as a structure (3)', () => {
    expect(found('CCCCCCCC')).toEqual(['CCCCCCCC']);
  });

  test('finds nothing in ordinary text, without calling RDKit (4)', () => {
    // Assemble
    const { smiles, counts } = detector();
    const text = `${ordinaryText()} C8H10N4O2 BSYNRYMUTXBXSQ-UHFFFAOYSA-N 9f86d081884c7d65 [x] ["Read"]`;

    // Act
    const spans = smiles.find(text);

    // Assert
    expect(spans).toEqual([]);
    expect(counts.getMol).toBe(0);
  });

  test('gives one start per compound and one placeholder per spelling (7; #121)', () => {
    // Assemble
    const map = new TokenMap(KEY);
    const drugs = [ASPIRIN_SPELLINGS, ACETAMINOPHEN_SPELLINGS, CAFFEINE_SPELLINGS];

    // Act
    const perDrug = drugs.map((spellings) => placeholders(spellings.join(' and '), map));

    // Assert: three spellings each, three placeholders each, one start per drug, three starts
    expect(perDrug.map((found) => new Set(found).size)).toEqual([3, 3, 3]);
    expect(perDrug.map((found) => new Set(found.map(startOf)).size)).toEqual([1, 1, 1]);
    expect(new Set(perDrug.flat().map(startOf)).size).toBe(3);
  });

  test('replaces only listed structures in denylist mode, matching salts and other spellings (8)', () => {
    // Assemble
    const listed = (key: string) => key === 'BSYNRYMUTXBXSQ';
    const texts = [...ASPIRIN_SPELLINGS, SODIUM_ASPIRINATE, CAFFEINE, IBUPROFEN];

    // Act
    const spans = texts.map((text) => found(text, { mode: 'denylist', listed }));

    // Assert
    expect(spans).toEqual([...[...ASPIRIN_SPELLINGS, SODIUM_ASPIRINATE].map((t) => [t]), [], []]);
  });

  test('matches a listed drug written as a salt whose counterion is larger (8)', () => {
    // Assemble: hydroxyzine is listed; its pamoate's largest fragment is the counterion.
    const listed = (key: string) => key === 'ZQDWXGKKHFNSQK';

    // Act and assert
    expect(found(HYDROXYZINE_PAMOATE, { mode: 'denylist', listed })).toEqual([HYDROXYZINE_PAMOATE]);
  });

  test('passes an unkeyable structure in denylist mode and replaces it in all mode (9)', () => {
    // Assemble
    const star = 'Cc1ccc(*)cc1C(=O)NC';

    // Act and assert
    expect(found(star, { mode: 'denylist', listed: () => true })).toEqual([]);
    expect(found(star)).toEqual([star]);
  });

  test('computes no InChI in all mode (13)', () => {
    // Assemble
    const { smiles, counts } = detector();

    // Act
    smiles.find(`${HYDROXYZINE_PAMOATE} ${SODIUM_ASPIRINATE}`);

    // Assert
    expect(counts.inchi).toBe(0);
  });

  test('finds 2,000 structures in a 2,000-row CSV and none in 1 MB of ordinary text (13)', () => {
    // Assemble
    const { smiles, counts } = detector();
    const drugs = [ASPIRIN, ACETAMINOPHEN_SPELLINGS[0], CAFFEINE, IBUPROFEN];
    const csv = Array.from(
      { length: 2000 },
      (row, i) => `CUST-${String(i)},${String(drugs[i % 4])},${String(i)}.5`,
    );
    let ordinary = ordinaryText();
    while (ordinary.length < 1024 * 1024) ordinary += ordinary;

    // Act
    const inCsv = smiles.find(csv.join('\n')).length;
    const parsesForCsv = counts.getMol;
    const inOrdinary = smiles.find(ordinary).length;

    // Assert
    expect([inCsv, parsesForCsv, inOrdinary, counts.getMol - parsesForCsv]).toEqual([
      2000, 2000, 0, 0,
    ]);
  });

  test('makes the scrubber block a request when RDKit throws on it (11)', async () => {
    // Assemble
    const up = await upstream((request, response) => response.end('ok'));
    const decisions: Decision[] = [];
    const smiles = createSmilesDetector({
      name: 'structure',
      prefix: 'MOL',
      mode: 'all',
      molecules: createMolecules(counting(RDKIT, { getMol: true }).rdkit),
      listed: never,
    });
    const handler = createScrubber({
      key: KEY,
      detectors: [smiles],
      forward: localForwarder(up.port),
      report: (decision) => decisions.push(decision),
    });
    const proxy = await proxyWith(handler);

    // Act
    const { reply, body } = await call(proxy.port, { body: modelRequest(ASPIRIN) });

    // Assert
    expect(reply.statusCode).toBe(400);
    expect(body.toString()).not.toContain(ASPIRIN);
    expect(decisions.map((decision) => [decision.action, decision.reason])).toEqual([
      ['blocked', 'the scan failed'],
    ]);
    expect(up.connections()).toBe(0);
  });
});

// E4 (#118): a protected structure's CXSMILES block travels inside its placeholder.
describe('smiles detector with CXSMILES blocks', () => {
  const ASPIRIN_KEY = 'BSYNRYMUTXBXSQ';

  test('covers the block in the span and leaves the rest of the sentence (1)', () => {
    // Assemble
    const text = `The compound ${IBUPROFEN_CX} is potent.`;

    // Act
    const out = tokenizeText(text, [detector().smiles], new TokenMap(KEY)).text;

    // Assert
    expect(found(text)).toEqual([IBUPROFEN_CX]);
    expect(out).toMatch(/^The compound MOL_[a-z2-7]{12} is potent\.$/);
  });

  test("covers a block RDKit can't parse, giving RDKit only the structure (4)", () => {
    // Assemble
    const given: string[] = [];
    const spy: RDKitModule = {
      ...RDKIT,
      get_mol: (smiles) => {
        given.push(smiles);
        return RDKIT.get_mol(smiles);
      },
      get_inchikey_for_inchi: (inchi) => RDKIT.get_inchikey_for_inchi(inchi),
      enable_logging: () => {
        RDKIT.enable_logging();
      },
      disable_logging: () => {
        RDKIT.disable_logging();
      },
    };
    const text = `${ASPIRIN} |THB:1:2:3.4:5.6|`;

    // Act
    const spans = detector({ molecules: createMolecules(spy) }).smiles.find(text);

    // Assert
    expect(spans.map((span) => text.slice(span.start, span.end))).toEqual([text]);
    expect(given.length).toBeGreaterThan(0);
    expect(given.filter((smiles) => smiles.includes('|'))).toEqual([]);
  });

  test("covers a listed structure's block in denylist mode and leaves an unlisted one whole (7)", () => {
    // Assemble
    const listed = (key: string) => key === ASPIRIN_KEY;
    const text = `${ASPIRIN_COORDS} and ${CAFFEINE} |r|`;

    // Act
    const out = tokenizeText(
      text,
      [detector({ mode: 'denylist', listed }).smiles],
      new TokenMap(KEY),
    ).text;

    // Assert
    expect(found(text, { mode: 'denylist', listed })).toEqual([ASPIRIN_COORDS]);
    expect(out).toMatch(new RegExp(`^MOL_[a-z2-7]{12} and ${escape(CAFFEINE)} \\|r\\|$`));
  });

  test('gives the bare structure and each block its own placeholder, each restored as written (8)', () => {
    // Assemble
    const map = new TokenMap(KEY);
    const text = `${STEREO_IBUPROFEN} |&1:10| then ${STEREO_IBUPROFEN} |o1:10| then ${STEREO_IBUPROFEN}.`;

    // Act
    const tokenized = tokenizeText(text, [detector().smiles], map).text;

    // Assert
    expect(new Set(tokenized.match(/MOL_[a-z2-7]{12}/g)).size).toBe(3);
    expect(tokenized).not.toContain('|');
    expect(restoreText(tokenized, map)).toBe(text);
  });

  test('matches a CXSMILES with the keys the import made from the bare structure (9)', async () => {
    // Assemble: the keys an import of the bare structure writes to a list.
    const molecules = await loadMolecules(() => Promise.resolve(RDKIT));
    const { blocks } = keysOf([{ at: 1, text: ASPIRIN }], molecules);

    // Act
    const spans = found(ASPIRIN_COORDS, { mode: 'denylist', listed: (key) => blocks.has(key) });

    // Assert
    expect([...blocks]).toEqual([ASPIRIN_KEY]);
    expect(spans).toEqual([ASPIRIN_COORDS]);
  });

  test('makes the scrubber block a request whose block is over the limit (13)', async () => {
    // Assemble
    const up = await upstream((request, response) => response.end('ok'));
    const decisions: Decision[] = [];
    const handler = createScrubber({
      key: KEY,
      detectors: [detector().smiles],
      forward: localForwarder(up.port),
      report: (decision) => decisions.push(decision),
    });
    const proxy = await proxyWith(handler);
    const block = `|a${'x'.repeat(MAX_CX_BLOCK_CHARS - 2)}|`;

    // Act
    const { reply, body } = await call(proxy.port, { body: modelRequest(`${ASPIRIN} ${block}`) });

    // Assert
    expect(reply.statusCode).toBe(400);
    expect(body.toString()).not.toContain(ASPIRIN);
    expect(decisions.map((decision) => [decision.action, decision.reason])).toEqual([
      ['blocked', 'the scan failed'],
    ]);
    expect(up.connections()).toBe(0);
  });

  test('covers the block of a CXSMILES JSON-escaped in a tool result (15)', () => {
    // Assemble: a tool result holding a JSON document, as text.
    const text = JSON.stringify({ rows: [`id,smiles\n1,${ASPIRIN_COORDS}\n`] });

    // Act and assert
    expect(found(text)).toEqual([ASPIRIN_COORDS]);
  });

  test('finds no second span inside a covered block (16)', () => {
    // Assemble: a data label in the block that is itself a structure.
    const text = `${ASPIRIN} |SgD:0:note:${CAFFEINE}::::| done`;

    // Act and assert
    expect(found(text)).toEqual([text.slice(0, -' done'.length)]);
  });

  test('gives two CXSMILES on one line a span each, with its block', () => {
    expect(found(`${IBUPROFEN_CX}, ${ASPIRIN_COORDS}; end`)).toEqual([
      IBUPROFEN_CX,
      ASPIRIN_COORDS,
    ]);
  });
});

// E5 (#121): structures restore exactly as written, spellings sharing a start.
describe('smiles detector with exact spellings', () => {
  test('gives two spellings of aspirin placeholders sharing 7 characters, each restored as written (1)', () => {
    // Assemble
    const map = new TokenMap(KEY);
    const text = `${ASPIRIN} on file, ${String(ASPIRIN_SPELLINGS[1])} in the export`;

    // Act
    const tokenized = tokenizeText(text, [detector().smiles], map).text;
    const [first, second] = tokenized.match(/MOL_[a-z2-7]{12}/g) ?? [];

    // Assert: before #121 both were one placeholder and came back as the first spelling.
    expect(first).not.toBe(second);
    expect(startOf(String(first))).toBe(startOf(String(second)));
    expect(restoreText(tokenized, map)).toBe(text);
  });

  test('gives stereo forms and salts different starts (6)', () => {
    // Assemble
    const map = new TokenMap(KEY);

    // Act
    const stereo = placeholders(`${S_IBUPROFEN} vs ${R_IBUPROFEN}`, map).map(startOf);
    const salt = placeholders(`${ASPIRIN} vs ${SODIUM_ASPIRINATE}`, map).map(startOf);

    // Assert
    expect([new Set(stereo).size, new Set(salt).size]).toEqual([2, 2]);
  });

  test('gives a CXSMILES its own start, keyed as written (7)', () => {
    // Assemble
    const map = new TokenMap(KEY);
    const text = `${STEREO_IBUPROFEN} and ${IBUPROFEN_CX} and ${IBUPROFEN_CX}`;

    // Act
    const found = placeholders(text, map);

    // Assert: the bare structure and the CXSMILES differ from the start; one CXSMILES, one placeholder
    expect(startOf(String(found[0]))).not.toBe(startOf(String(found[1])));
    expect(found[1]).toBe(found[2]);
  });
});

describe('smiles detector with Markdown emphasis stars', () => {
  const aspirinKey = createMolecules(RDKIT).read(ASPIRIN, { keyFrom: 8 })?.fragments[0]?.key ?? '';
  const denylistOpts = { mode: 'denylist' as const, listed: (key: string) => key === aspirinKey };

  test('should protect listed SMILES wrapped in **, *, ***, or single-sided ** and * in denylist mode with the same placeholder as plain', () => {
    const map = new TokenMap(KEY);
    const { smiles } = detector(denylistOpts);
    const plainToken = /MOL_[a-z2-7]{12}/.exec(
      tokenizeText(`sent ${ASPIRIN}.`, [smiles], map).text,
    )?.[0];
    expect(plainToken).toBeDefined();
    const token = String(plainToken);

    const cases: readonly (readonly [string, string])[] = [
      [`sent **${ASPIRIN}**.`, `sent **${token}**.`],
      [`sent *${ASPIRIN}*.`, `sent *${token}*.`],
      [`sent ***${ASPIRIN}***.`, `sent ***${token}***.`],
      [`**Aspirin is ${ASPIRIN}**`, `**Aspirin is ${token}**`],
      [`**${ASPIRIN} is aspirin**`, `**${token} is aspirin**`],
      [`*italic text ${ASPIRIN}*`, `*italic text ${token}*`],
      [`**smiles=${ASPIRIN}**`, `**smiles=${token}**`],
      [`**(${ASPIRIN})**`, `**(${token})**`],
    ];
    for (const [input, expected] of cases) {
      expect(tokenizeText(input, [smiles], map).text).toBe(expected);
      expect(restoreText(expected, map)).toBe(input);
    }
  });

  test('should preserve Markdown stars and use the same placeholder as plain in all mode', () => {
    const map = new TokenMap(KEY);
    const { smiles } = detector({ mode: 'all' });
    const plainToken = /MOL_[a-z2-7]{12}/.exec(
      tokenizeText(`sent ${ASPIRIN}.`, [smiles], map).text,
    )?.[0];
    expect(plainToken).toBeDefined();
    const token = String(plainToken);

    expect(tokenizeText(`sent **${ASPIRIN}**.`, [smiles], map).text).toBe(`sent **${token}**.`);
    expect(tokenizeText(`sent *${ASPIRIN}*.`, [smiles], map).text).toBe(`sent *${token}*.`);
    expect(tokenizeText(`sent ***${ASPIRIN}***.`, [smiles], map).text).toBe(`sent ***${token}***.`);
    expect(tokenizeText(`**Aspirin is ${ASPIRIN}**`, [smiles], map).text).toBe(
      `**Aspirin is ${token}**`,
    );
    expect(tokenizeText(`**${ASPIRIN} is aspirin**`, [smiles], map).text).toBe(
      `**${token} is aspirin**`,
    );
  });

  test('should leave unlisted starred SMILES untouched in denylist mode and preserve single-end and internal wildcard R-groups in all mode', () => {
    expect(found(`**${IBUPROFEN}**`, denylistOpts)).toEqual([]);
    expect(found(`*${IBUPROFEN}*`, denylistOpts)).toEqual([]);
    expect(found(`*Cc1ccccc1C(=O)NC`, denylistOpts)).toEqual([]);
    expect(found('Cc1ccc(*)cc1C(=O)NC', denylistOpts)).toEqual([]);

    // In all mode, genuine single-end and internal wildcard R-groups stay intact as whole molecules.
    expect(found('*Cc1ccccc1C(=O)NC', { mode: 'all' })).toEqual(['*Cc1ccccc1C(=O)NC']);
    expect(found('Cc1ccc(*)cc1C(=O)NC', { mode: 'all' })).toEqual(['Cc1ccc(*)cc1C(=O)NC']);
  });

  test('should produce zero false positives on ordinary Markdown bold and italic prose', () => {
    const prose = '**important** *note* ***bold-italic*** **foo/bar** **C=O** **CCCCCCCC**';
    expect(found(prose, denylistOpts)).toEqual([]);
    expect(found('**important** *note* ***bold-italic*** **foo/bar**', { mode: 'all' })).toEqual(
      [],
    );
  });
});
