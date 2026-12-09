import { loadConfig } from '../config.ts';
import { controlRequest, type ControlRequest } from '../control.ts';
import { loadKey } from '../key.ts';
import type { SecretStore } from '../keychain.ts';
import { queryStatus } from '../serve.ts';
import { MIN_HEAVY_ATOMS } from './candidates.ts';
import { COUNTERIONS } from './counterions.ts';
import { listExists, readDenylist, removeList, writeList } from './denylist.ts';
import type { Molecules } from './molecules.ts';
import { loadMolecules, SmilesError } from './prepare.ts';
import type { RDKitModule } from './rdkit.ts';
import { rowsOf, type Format, type Row, type Rows } from './rows.ts';

/** The most row numbers a report lists per reason; the rest are counted. */
const MAX_LISTED = 20;

/** The import can't go ahead; the message gives counts and row numbers, never a row's content. */
export class ImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImportError';
  }
}

/** Rows no list can protect, by reason, as row numbers. */
interface Refused {
  readonly unreadable: number[];
  readonly unkeyed: number[];
  readonly small: number[];
}

/** What the rows of an input key to. */
export interface Keyed {
  readonly blocks: ReadonlySet<string>;
  readonly refused: Refused;
  readonly counterions: number;
}

/**
 * The InChIKey first blocks of every row, as matching keys them (decision 39): each fragment with
 * at least MIN_HEAVY_ATOMS heavy atoms, minus common counterions beside another one (decision 40).
 */
export function keysOf(rows: readonly Row[], molecules: Molecules): Keyed {
  const blocks = new Set<string>();
  const refused: Refused = { unreadable: [], unkeyed: [], small: [] };
  let counterions = 0;
  for (const row of rows) {
    let molecule;
    try {
      molecule =
        row.text === '' ? undefined : molecules.read(row.text, { keyFrom: MIN_HEAVY_ATOMS });
    } catch {
      // read throws only a MoleculeError (RDKit failed on this row): the row is refused, as one
      // RDKit can't read, so it still stops the import.
      molecule = undefined;
    }
    if (molecule === undefined) {
      refused.unreadable.push(row.at);
      continue;
    }
    const large = molecule.fragments.filter((fragment) => fragment.heavyAtoms >= MIN_HEAVY_ATOMS);
    const keyed = large.flatMap((fragment) => (fragment.key === undefined ? [] : [fragment.key]));
    if (large.length === 0 || keyed.length === 0) {
      (large.length === 0 ? refused.small : refused.unkeyed).push(row.at);
      continue;
    }
    const drugs = keyed.filter((key) => !COUNTERIONS.has(key));
    const kept = drugs.length > 0 ? drugs : keyed;
    counterions += keyed.length - kept.length;
    for (const key of kept) blocks.add(key);
  }
  return { blocks, refused, counterions };
}

const plural = (count: number, one: string, many = `${one}s`) =>
  `${String(count)} ${count === 1 ? one : many}`;

function numbers(unit: Rows['unit'], at: readonly number[]): string {
  const listed = at.slice(0, MAX_LISTED).map(String).join(', ');
  const more = at.length > MAX_LISTED ? ` and ${String(at.length - MAX_LISTED)} more` : '';
  return `${at.length === 1 ? unit : `${unit}s`} ${listed}${more}`;
}

/** The refused rows by reason, one line each; empty when none was refused. */
function refusedLines(unit: Rows['unit'], refused: Refused): string[] {
  const reasons: readonly (readonly [string, readonly number[]])[] = [
    ["RDKit can't read", refused.unreadable],
    ['no InChIKey (e.g. a * atom)', refused.unkeyed],
    [`fewer than ${String(MIN_HEAVY_ATOMS)} heavy atoms`, refused.small],
  ];
  return reasons
    .filter(([, at]) => at.length > 0)
    .map(([reason, at]) => `  ${reason}: ${numbers(unit, at)}`);
}

export interface AddRequest {
  readonly text: string;
  readonly format: Format;
  readonly name: string;
  readonly column?: string;
  readonly skipBad: boolean;
  /** Swap the whole list instead of adding to it (#126). */
  readonly replace: boolean;
}

export interface ListDeps {
  readonly store: SecretStore;
  readonly loadRDKit?: () => Promise<RDKitModule>;
  readonly now?: () => Date;
}

/** The smiles detector's name, which names its denylist folder. */
function detectorOf(dir: string): string {
  const { smiles } = loadConfig(dir);
  if (smiles === undefined) {
    throw new SmilesError('no smiles detector in the config: add one to config.toml');
  }
  return smiles.name;
}

/** `denylist add`: keys the request's rows and writes them as the list it names. */
export async function addList(dir: string, request: AddRequest, deps: ListDeps): Promise<string> {
  const detector = detectorOf(dir);
  const { rows, unit } = rowsOf(request.text, request.format, request.column);
  const keyed = keysOf(rows, await loadMolecules(deps.loadRDKit));
  const refused = refusedLines(unit, keyed.refused);
  const bad =
    keyed.refused.unreadable.length + keyed.refused.unkeyed.length + keyed.refused.small.length;
  if (bad > 0 && !request.skipBad) {
    throw new ImportError(
      [
        `${String(bad)} of ${plural(rows.length, 'row')} can't be protected, nothing written:`,
        ...refused,
        `fix them, or add --skip-bad to import the other ${String(rows.length - bad)}`,
      ].join('\n'),
    );
  }
  // Adding nothing to a list is a no-op; replacing a list with nothing, or creating an empty one,
  // would protect nothing and is refused.
  if (keyed.blocks.size === 0 && (request.replace || !listExists(dir, detector, request.name))) {
    throw new ImportError(
      `no structures to import: nothing written, any list "${request.name}" unchanged`,
    );
  }
  const now = deps.now ?? (() => new Date());
  const mode = request.replace ? 'replace' : 'append';
  const proxied = await throughProxy(dir, {
    op: request.replace ? 'denylist-write' : 'denylist-append',
    name: request.name,
    blocks: [...keyed.blocks],
    rows: rows.length,
  });
  // No proxy running: the key is read here, the one Keychain dialog of an import.
  const written =
    proxied ??
    writeList(
      dir,
      detector,
      request.name,
      { key: loadKey(dir, deps.store), blocks: keyed.blocks, rows: rows.length },
      now(),
      mode,
    );
  const change =
    mode === 'replace'
      ? `(+${String(written.added)} new, -${String(written.gone)} gone)`
      : `(+${String(written.added)} new)`;
  return [
    `${request.name}: ${plural(written.keys, 'key')} from ${plural(rows.length, 'row')} ${change}`,
    ...(keyed.counterions > 0 ? [`  ${plural(keyed.counterions, 'counterion')} skipped`] : []),
    ...(refused.length > 0
      ? [
          `  ${plural(bad, 'row')} not imported (--skip-bad):`,
          ...refused.map((line) => `  ${line}`),
        ]
      : []),
    proxied === undefined ? 'the proxy reads it when it starts' : inUse(proxied.listed),
    '',
  ].join('\n');
}

/** `denylist list`: each list's counts and date, and the unique total. */
export function listLists(dir: string): string {
  const detector = detectorOf(dir);
  const { lists, digests } = readDenylist(dir, detector);
  if (lists.length === 0) return 'no lists: amygdala denylist add <file>\n';
  const width = Math.max(...lists.map((list) => list.name.length));
  return [
    ...lists.map(
      (list) =>
        `${detector}  ${list.name.padEnd(width)}  ${plural(list.keys, 'key')} from ${plural(list.rows, 'row')}, added ${list.added.slice(0, 10)}`,
    ),
    plural(digests.size, 'unique key'),
    '',
  ].join('\n');
}

/** `denylist remove`: takes one list out. */
export async function removeNamed(dir: string, name: string): Promise<string> {
  const detector = detectorOf(dir);
  const proxied = await throughProxy(dir, { op: 'denylist-remove', name });
  const keys = proxied?.keys ?? removeList(dir, detector, name);
  const after = proxied === undefined ? [] : [inUse(proxied.listed)];
  return [`removed ${name} (${plural(keys, 'key')})`, ...after, ''].join('\n');
}

interface Changed {
  readonly keys: number;
  readonly added: number;
  readonly gone: number;
  readonly listed: number;
}

/** What the running proxy says after a change; an empty denylist protects no structure. */
const inUse = (listed: number) =>
  listed === 0
    ? 'the running proxy now lists nothing: no structure is protected until you add a list'
    : `the running proxy uses it now: ${plural(listed, 'key')} listed`;

/**
 * The change made by the serve running for `dir`, which hashes with the key it holds, so no
 * Keychain dialog appears (#106); undefined when none runs.
 */
async function throughProxy(
  dir: string,
  request: Exclude<ControlRequest, { op: 'status' }>,
): Promise<Changed | undefined> {
  if ((await queryStatus(dir)) === undefined) return undefined;
  const reply = Object(await controlRequest(dir, request)) as Record<string, unknown>;
  if (reply.ok !== true) throw new ImportError(`the running proxy refused: ${String(reply.error)}`);
  const count = (field: string) => (typeof reply[field] === 'number' ? reply[field] : 0);
  return {
    keys: count('keys'),
    added: count('added'),
    gone: count('gone'),
    listed: count('listed'),
  };
}
