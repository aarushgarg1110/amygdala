import { createPatternDetector, type PatternConfig } from './detectors/pattern.ts';
import { assertPrefix } from './placeholder.ts';

/** Where a protected value sits in a string, and the form its placeholder is derived from. */
export interface Span {
  readonly start: number;
  readonly end: number;
  readonly canonical: string;
}

/** Finds protected values in text. Each detector decides for itself what counts. */
export interface Detector {
  /** `<kind>:<name>`. It goes into the placeholder's HMAC, so it must never change. */
  readonly name: string;
  readonly prefix: string;
  /** Spans sorted by start, never overlapping. */
  find(text: string): readonly Span[];
  /**
   * Changes whenever what the detector finds can change, such as a denylist reload, so scans
   * cached before it are dropped (#127). A detector that never changes leaves it out.
   */
  readonly revision?: () => number;
}

/** One `[[detectors]]` entry of the config. New kinds join this union and FACTORIES. */
export type DetectorConfig = PatternConfig;

type Factory<C> = (config: C) => Detector;

// One factory per kind: the mapped type makes a kind without a factory a compile error.
const FACTORIES: {
  readonly [K in DetectorConfig['kind']]: Factory<Extract<DetectorConfig, { kind: K }>>;
} = { pattern: createPatternDetector };

const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** The name and prefix every detector entry has, whatever its kind. */
export interface Identity {
  readonly name: string;
  readonly prefix: string;
}

/** Checks one entry after another: each name and prefix well formed, and none used twice. */
function identityChecker(): (entry: Identity) => void {
  const names = new Set<string>();
  const prefixes = new Set<string>();
  return ({ name, prefix }) => {
    if (!NAME_PATTERN.test(name)) {
      throw new Error('detector name must be lowercase letters, digits and hyphens');
    }
    assertPrefix(prefix);
    if (names.has(name)) throw new Error(`duplicate detector name "${name}"`);
    if (prefixes.has(prefix)) throw new Error(`duplicate prefix "${prefix}"`);
    names.add(name);
    prefixes.add(prefix);
  };
}

/** Throws on the first entry whose name or prefix is malformed or already used. */
export function checkIdentities(entries: readonly Identity[]): void {
  entries.forEach(identityChecker());
}

/** Detectors for the config's entries, in order. Throws on the first entry that can't be built. */
export function buildDetectors(configs: readonly DetectorConfig[]): readonly Detector[] {
  const check = identityChecker();
  return configs.map((config) => {
    // Config comes from a file, so its kind is checked at run time, not just by the types.
    if (!Object.hasOwn(FACTORIES, config.kind)) {
      throw new Error(`unknown detector kind "${config.kind}"`);
    }
    check(config);
    return FACTORIES[config.kind](config);
  });
}
