import type { Detector } from '../engine/detector.ts';
import { denylistDigest, readDenylist } from './denylist.ts';
import { createMolecules } from './molecules.ts';
import { loadRDKit, MoleculesMissingError, type RDKitModule } from './rdkit.ts';
import { createSmilesDetector, type SmilesConfig, type SmilesMode } from './smiles.ts';

/** The smiles detector can't start; the message says why and what to do. */
export class SmilesError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SmilesError';
  }
}

/** A smiles detector whose RDKit and denylist have loaded, waiting only for the key. */
export interface PreparedSmiles {
  readonly mode: SmilesMode;
  /** Digests on the denylist; 0 in `all` mode, which reads none. */
  readonly entries: number;
  detector(key: Uint8Array): Detector;
}

/**
 * RDKit and the denylist for `config`, loaded and checked before the key is read, so a start that
 * can't succeed never shows the password dialog (4.2).
 */
export async function prepareSmiles(
  dir: string,
  config: SmilesConfig,
  load: () => Promise<RDKitModule> = loadRDKit,
): Promise<PreparedSmiles> {
  let rdkit: RDKitModule;
  try {
    rdkit = await load();
  } catch (error) {
    if (error instanceof MoleculesMissingError) {
      throw new SmilesError('the smiles detector needs RDKit: run npm run add-molecules', {
        cause: error,
      });
    }
    const reason = (error as NodeJS.ErrnoException).code ?? (error as Error).name;
    throw new SmilesError(`RDKit failed to load (${reason})`, { cause: error });
  }
  const digests = config.mode === 'denylist' ? readDenylist(dir) : new Set<string>();
  // A denylist protecting nothing would give false confidence (decision 39, as decision 32).
  if (config.mode === 'denylist' && digests.size === 0) {
    throw new SmilesError('no structures on the denylist: amygdala denylist add <file>');
  }
  const molecules = createMolecules(rdkit);
  return {
    mode: config.mode,
    entries: digests.size,
    detector: (key) =>
      createSmilesDetector({
        name: config.name,
        prefix: config.prefix,
        mode: config.mode,
        molecules,
        listed: (block) => digests.has(denylistDigest(key, block)),
      }),
  };
}
