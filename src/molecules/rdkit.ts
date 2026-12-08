import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isRecord } from '../engine/stream.ts';

/** RDKit's own install folder, filled by `npm run add-molecules` and nothing else (decision 38). */
export const MOLECULES_DIR = fileURLToPath(new URL('../../molecules/', import.meta.url));
const PACKAGE = '@rdkit/rdkit';

/** The parts of an RDKit.js molecule amygdala uses. It lives in WebAssembly memory until `delete`. */
export interface RDKitMol {
  readonly get_num_atoms: () => number;
  readonly get_smiles: () => string;
  readonly get_inchi: () => string;
  readonly get_frags: () => { readonly molList: RDKitMolList };
  readonly delete: () => void;
}

/** A molecule's fragments, read once from the start; it too must be deleted. */
export interface RDKitMolList {
  readonly at_end: () => boolean;
  readonly next: () => RDKitMol;
  readonly delete: () => void;
}

/** The parts of the RDKit.js module amygdala uses. */
export interface RDKitModule {
  /** Null when RDKit can't read the text. */
  readonly get_mol: (smiles: string) => RDKitMol | null;
  readonly get_inchikey_for_inchi: (inchi: string) => string;
  readonly enable_logging: () => void;
  readonly disable_logging: () => void;
}

/** RDKit isn't installed where amygdala looks for it. */
export class MoleculesMissingError extends Error {
  constructor(options?: ErrorOptions) {
    super('RDKit is not installed: run npm run add-molecules', options);
    this.name = 'MoleculesMissingError';
  }
}

const FUNCTIONS = ['get_mol', 'get_inchikey_for_inchi', 'enable_logging', 'disable_logging'];

const isRDKitModule = (value: unknown): value is RDKitModule =>
  isRecord(value) && FUNCTIONS.every((name) => typeof value[name] === 'function');

/** RDKit.js, loaded from `dir` (the molecules folder unless a test points elsewhere). */
export async function loadRDKit(dir = MOLECULES_DIR): Promise<RDKitModule> {
  let entry: string;
  try {
    entry = createRequire(join(dir, 'package.json')).resolve(PACKAGE);
  } catch (error) {
    throw new MoleculesMissingError({ cause: error });
  }
  // A dynamic import always gives a module namespace; a CommonJS module's exports are its default.
  const imported = (await import(pathToFileURL(entry).href)) as { readonly default?: unknown };
  const init = imported.default;
  if (typeof init !== 'function') throw new Error(`${PACKAGE} has no init function`);
  const module: unknown = await (init as () => unknown)();
  if (!isRDKitModule(module)) throw new Error(`${PACKAGE} lacks a function amygdala uses`);
  return module;
}
