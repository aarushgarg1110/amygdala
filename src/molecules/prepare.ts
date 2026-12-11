import type { Detector } from '../engine/detector.ts';
import { checkKey, denylistDigest, readDenylist, type Denylist } from './denylist.ts';
import { createInchiDetector, createInchiKeyDetector } from './inchi.ts';
import { createMolecules, type Molecules } from './molecules.ts';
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
  /** Digests on the denylist now; 0 in `all` mode, which reads none. */
  entries(): number;
  /** Throws if a list was made with another key. */
  detector(key: Uint8Array): Detector;
  /** SMILES plus companion InChIKey and InChI detectors sharing the same denylist (#165). */
  detectors(key: Uint8Array): readonly Detector[];
  /**
   * Reads the lists again, checks them against `key` and swaps them in at once, so a running
   * proxy uses a changed list on its next request (#106). Returns the digests now listed; on a
   * throw the lists in use stay as they were.
   */
  reload(key: Uint8Array): number;
}

/** RDKit behind the Molecules adapter, or a SmilesError saying what to do. */
export async function loadMolecules(
  load: () => Promise<RDKitModule> = loadRDKit,
): Promise<Molecules> {
  try {
    return createMolecules(await load());
  } catch (error) {
    if (error instanceof MoleculesMissingError) {
      throw new SmilesError('the smiles detector needs RDKit: run npm run add-molecules', {
        cause: error,
      });
    }
    const reason = (error as NodeJS.ErrnoException).code ?? (error as Error).name;
    throw new SmilesError(`RDKit failed to load (${reason})`, { cause: error });
  }
}

/**
 * RDKit and the denylist for `config`, loaded and checked before the key is read, so a start that
 * can't succeed never shows the password dialog (4.2).
 */
export async function prepareSmiles(
  dir: string,
  config: SmilesConfig,
  load?: () => Promise<RDKitModule>,
): Promise<PreparedSmiles> {
  const molecules = await loadMolecules(load);
  const read = (): Denylist =>
    config.mode === 'denylist' ? readDenylist(dir, config.name) : { lists: [], digests: new Set() };
  let denylist = read();
  let revision = 0;
  // A denylist protecting nothing would give false confidence (decision 39, as decision 32).
  if (config.mode === 'denylist' && denylist.digests.size === 0) {
    throw new SmilesError('no structures on the denylist: amygdala denylist add <file>');
  }
  const makeDetectors = (key: Uint8Array): readonly [Detector, Detector, Detector] => {
    checkKey(denylist, key);
    const shared = {
      name: config.name,
      mode: config.mode,
      listed: (block: string) => denylist.digests.has(denylistDigest(key, block)),
      revision: () => revision,
    };
    return [
      createSmilesDetector({ ...shared, prefix: config.prefix, molecules }),
      createInchiKeyDetector(shared),
      createInchiDetector({ ...shared, molecules }),
    ];
  };
  return {
    mode: config.mode,
    entries: () => denylist.digests.size,
    detector: (key) => makeDetectors(key)[0],
    detectors: makeDetectors,
    reload: (key) => {
      const next = read();
      checkKey(next, key);
      denylist = next;
      revision += 1;
      return next.digests.size;
    },
  };
}
