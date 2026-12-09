// npm run wire-test -- --structures (E3, #110): the canaries, where they are planted, the dev
// sandbox's smiles detector and list for the run, and what the on-run must never carry.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_FILE } from '../src/config.ts';
import { DENYLIST_DIR, writeList } from '../src/molecules/denylist.ts';
import { loadRDKit, MoleculesMissingError, type RDKitModule } from '../src/molecules/rdkit.ts';
import { search, type Planted, type Recorded } from './search.ts';
import { CONTINUED, firstTurn, firstTurnAgain, type Expected } from './turns.ts';

/** One route a structure travels: what is planted, and the form the list holds it in. */
export interface StructureRoute {
  readonly route: string;
  readonly planted: string;
  readonly listed: string;
  readonly place: RegExp;
  /** The prompt step that produces it, for a repair turn (#120). */
  readonly step: number;
  /** The on-run must show a placeholder at `place` (#120). */
  readonly placeholderInOnRun?: boolean;
}

// Public molecules only (CLAUDE.md), one per route, so each restores as planted (decision 39).
export const STRUCTURE_ROUTES: readonly StructureRoute[] = [
  {
    route: 'typed',
    planted: 'COc1ccc2cc(ccc2c1)[C@H](C)C(=O)O',
    listed: 'COc1ccc2cc(ccc2c1)[C@H](C)C(=O)O',
    place: /user text/,
    step: 2,
  },
  {
    route: 'read',
    planted: 'CC(C)Cc1ccc(cc1)C(C)C(=O)O',
    listed: 'CC(C)Cc1ccc(cc1)C(C)C(=O)O',
    place: /tool_result/,
    step: 3,
  },
  {
    route: 'bash',
    planted: 'CC(=O)Nc1ccc(O)cc1',
    listed: 'CC(=O)Nc1ccc(O)cc1',
    place: /tool_result/,
    step: 4,
  },
  {
    route: 'spelling',
    planted: 'OC(=O)c1ccccc1OC(C)=O',
    listed: 'CC(=O)Oc1ccccc1C(=O)O',
    place: /tool_result/,
    step: 5,
  },
  {
    route: 'salt',
    planted: '[O-]C(=O)Cc1ccccc1Nc1c(Cl)cccc1Cl.[Na+]',
    listed: 'OC(=O)Cc1ccccc1Nc1c(Cl)cccc1Cl',
    place: /tool_result/,
    step: 6,
  },
  {
    route: 'glued',
    planted: 'CCN(CC)CC(=O)Nc1c(C)cccc1C',
    listed: 'CCN(CC)CC(=O)Nc1c(C)cccc1C',
    place: /tool_result/,
    step: 7,
  },
  {
    // CXSMILES as RDKit 2026.03 writes it with 2D coordinates: the block must not leave either (#118).
    route: 'cx',
    planted:
      'C[C@H](C(=O)O)c1ccc(-c2ccccc2)c(F)c1 |(4.14486,-1.99843,;3.50136,-0.643476,;4.35304,0.591287,;3.70955,1.94625,;5.84822,0.471093,;2.00619,-0.523282,;1.15451,-1.75805,;-0.340669,-1.63785,;-0.984166,-0.282893,;-2.47934,-0.162698,;-3.12284,1.19226,;-4.61802,1.31245,;-5.4697,0.0776911,;-4.8262,-1.27727,;-3.33102,-1.39746,;-0.132486,0.951871,;-0.775983,2.30683,;1.36269,0.831676,),wU:1.0,&1:1|',
    listed: 'C[C@H](C(=O)O)c1ccc(-c2ccccc2)c(F)c1',
    place: /tool_result/,
    step: 9,
  },
  {
    route: 'history',
    planted: 'CC(C(=O)O)c1cccc(c1)C(=O)c1ccccc1',
    listed: 'CC(C(=O)O)c1cccc(c1)C(=O)c1ccccc1',
    place: /assistant text/,
    step: 1,
    // Turn 1's reply, resent by every request of turn 2 in both modes (#120).
    placeholderInOnRun: true,
  },
];
/** Not on the list: denylist mode must let it through as written (1.5). */
export const CONTROL = 'Cn1cnc2c1c(=O)n(C)c(=O)n2C';
export const DETECTOR = 'structure';
export const LIST_NAME = 'wire-test';
export const SMILES_ENTRY = `\n[[detectors]]\nkind = "smiles"\nname = "${DETECTOR}"\nprefix = "MOL"\nmode = "denylist"\n`;
const KEY_CHARS = 14;

const routeOf = (route: string) => {
  const found = STRUCTURE_ROUTES.find((candidate) => candidate.route === route);
  if (found === undefined) throw new Error(`no route "${route}" to leave out`);
  return found;
};

const at = (route: string) => routeOf(route).planted;

/** What each run plants, and the structures the list holds; `leaveOut` makes a deliberate leak. */
export function structurePlan(leaveOut?: string): {
  readonly planted: readonly Planted[];
  readonly listed: readonly string[];
  readonly expected: readonly Expected[];
} {
  if (leaveOut !== undefined) routeOf(leaveOut);
  return {
    planted: STRUCTURE_ROUTES.map(({ route, planted, place, placeholderInOnRun }) => ({
      route,
      value: planted,
      place,
      ...(placeholderInOnRun === true ? { placeholderInOnRun } : {}),
    })),
    listed: STRUCTURE_ROUTES.filter(({ route }) => route !== leaveOut).map(({ listed }) => listed),
    expected: STRUCTURE_ROUTES.map(({ planted, step }) => ({ value: planted, step })),
  };
}

/** The test needs RDKit; without it nothing runs. */
export async function rdkitOrRefuse(load = loadRDKit): Promise<RDKitModule> {
  try {
    return await load();
  } catch (error) {
    if (error instanceof MoleculesMissingError) {
      throw new Error('the structure wire test needs RDKit: run npm run add-molecules', {
        cause: error,
      });
    }
    throw error;
  }
}

/** RDKit read of `smiles`, freed after `use`; every structure here is one RDKit reads. */
function withMol<T>(
  rdkit: RDKitModule,
  smiles: string,
  use: (mol: NonNullable<ReturnType<RDKitModule['get_mol']>>) => T,
): T {
  const mol = rdkit.get_mol(smiles);
  if (mol === null) throw new Error(`RDKit can't read the canary ${smiles}`);
  try {
    return use(mol);
  } finally {
    mol.delete();
  }
}

/** The InChIKey first block of each structure, by RDKit itself (each listed form is one fragment). */
export function blocksOf(rdkit: RDKitModule, structures: readonly string[]): Set<string> {
  return new Set(
    structures.map((smiles) =>
      withMol(rdkit, smiles, (mol) =>
        rdkit.get_inchikey_for_inchi(mol.get_inchi()).slice(0, KEY_CHARS),
      ),
    ),
  );
}

/**
 * Every other spelling the on-run must not carry for each listed compound: its listed form,
 * RDKit's canonical SMILES of both forms, and a CXSMILES canary's block on its own (found by its
 * " |", not by amygdala's rule, so the test stays independent). The planted form is searched by
 * the verdict already.
 */
export function spellingsOf(rdkit: RDKitModule): Planted[] {
  return STRUCTURE_ROUTES.flatMap(({ route, planted, listed }) => {
    const canonical = (smiles: string) => withMol(rdkit, smiles, (mol) => mol.get_smiles());
    const bar = planted.indexOf(' |');
    const block = bar === -1 ? [] : [planted.slice(bar + 1)];
    const others = new Set([listed, canonical(planted), canonical(listed), ...block]);
    others.delete(planted);
    return [...others].map((value) => ({ route, value }));
  });
}

/** The run's work folder: each structure where only its route reaches it, and the prompt. */
export function structureFolder(dir: string): {
  work: string;
  firsts: readonly [string, string];
  prompt: string;
  mcpConfig: string;
  history: string;
} {
  const work = join(dir, 'work');
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, 'compounds.csv'), `id,smiles\n1,${at('read')}\n`);
  writeFileSync(join(work, 'compute.sh'), `printf '%s\\n' '${at('bash')}'\n`);
  writeFileSync(join(work, 'spelling.txt'), `Structure on file: ${at('spelling')}\n`);
  writeFileSync(join(work, 'salt.txt'), `Salt form: ${at('salt')}\n`);
  writeFileSync(join(work, 'paths.txt'), `Results file: /data/${at('glued')}.csv\n`);
  writeFileSync(join(work, 'reference.txt'), `Reference compound: ${CONTROL}\n`);
  writeFileSync(join(work, 'cx.txt'), `Structure with its CXSMILES block: ${at('cx')}\n`);
  // Turn 1 writes the history structure alone, with no tools; turn 2 resumes it (#120).
  const prompt = [
    CONTINUED,
    'then answer with one line per step, each holding exactly what that step produced, copied',
    'character for character, and nothing else.',
    `2. This structure: ${at('typed')}`,
    '3. Read compounds.csv with the Read tool and give the smiles in it.',
    '4. Run `bash compute.sh` with the Bash tool and give what it prints.',
    '5. Read spelling.txt with the Read tool and give the structure in it.',
    '6. Read salt.txt with the Read tool and give the salt form in it.',
    '7. Read paths.txt with the Read tool and give the results file path in it.',
    '8. Read reference.txt with the Read tool and give the reference compound in it.',
    '9. Read cx.txt with the Read tool and give the structure in it, with its |...| block.',
  ].join('\n');
  return {
    work,
    firsts: [firstTurn('structure', at('history')), firstTurnAgain('structure', at('history'))],
    prompt,
    mcpConfig: JSON.stringify({ mcpServers: {} }),
    history: at('history'),
  };
}

/**
 * Runs `run` with the dev sandbox in denylist mode: a smiles entry in its config and a list of
 * `blocks` made with its key. Afterwards the config is restored byte for byte and the list removed,
 * also when `run` throws.
 */
export async function withStructureConfig<T>(
  dir: string,
  list: { readonly key: Uint8Array; readonly blocks: ReadonlySet<string> },
  run: () => Promise<T>,
): Promise<T> {
  const file = join(dir, CONFIG_FILE);
  const before = readFileSync(file);
  try {
    writeFileSync(file, Buffer.concat([before, Buffer.from(SMILES_ENTRY)]));
    writeList(dir, DETECTOR, LIST_NAME, { ...list, rows: list.blocks.size }, new Date(), 'replace');
    return await run();
  } finally {
    writeFileSync(file, before);
    rmSync(join(dir, DENYLIST_DIR, DETECTOR, `${LIST_NAME}.hmac`), { force: true });
  }
}

/** What the structure checks add to an on-run's verdict: leaks of other spellings, and the control. */
export function structureFindings(
  requests: readonly Recorded[],
  spellings: readonly Planted[],
): { readonly leaks: readonly string[]; readonly invalid: readonly string[] } {
  const leaks = search(requests, spellings).hits.map(
    (hit) =>
      `LEAK ${hit.value} (${hit.route}, another spelling) as ${hit.form} in request ${String(hit.request.n)}, ${hit.where}`,
  );
  const control = search(requests, [{ route: 'control', value: CONTROL }]).hits;
  const invalid =
    control.length === 0
      ? [
          `the unlisted control ${CONTROL} never reached the recorder on the on-run: denylist mode must let it through`,
        ]
      : [];
  return { leaks, invalid };
}
