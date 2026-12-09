import { inspect } from 'node:util';
import { placeholderFor } from './placeholder.ts';

/** Two different values produced one placeholder; amygdala stops rather than mix them up. */
export class PlaceholderCollisionError extends Error {
  constructor(placeholder: string) {
    // The message names the placeholder only: the values it would mix up are confidential.
    super(`two different values produced the placeholder ${placeholder}`);
    this.name = 'PlaceholderCollisionError';
  }
}

type Derive = typeof placeholderFor;

interface Entry {
  readonly detector: string;
  readonly canonical: string;
  readonly original: string;
}

/** Placeholder -> the real value it stands for. Memory only; it never prints its values. */
export class TokenMap {
  readonly #entries = new Map<string, Entry>();
  readonly #prefixes = new Set<string>();
  readonly #key: Uint8Array;
  readonly #derive: Derive;

  constructor(key: Uint8Array, derive: Derive = placeholderFor) {
    this.#key = key;
    this.#derive = derive;
  }

  /** The placeholder for `original`, a spelling of the value `canonical`; it restores to `original`. */
  issue(detector: string, prefix: string, canonical: string, original: string): string {
    const placeholder = this.#derive(this.#key, detector, prefix, canonical, original);
    const existing = this.#entries.get(placeholder);
    if (existing === undefined) {
      this.#entries.set(placeholder, { detector, canonical, original });
      // Read from what was issued, not the argument: that is what a reply can repeat.
      this.#prefixes.add(placeholder.replace(/_.*$/s, ''));
    } else if (
      existing.detector !== detector ||
      existing.canonical !== canonical ||
      existing.original !== original
    ) {
      throw new PlaceholderCollisionError(placeholder);
    }
    return placeholder;
  }

  /** The text `placeholder` was issued for, or undefined if this map never issued it. */
  original(placeholder: string): string | undefined {
    return this.#entries.get(placeholder)?.original;
  }

  get size(): number {
    return this.#entries.size;
  }

  /** The prefixes of every placeholder issued so far ("CUST", "KEY"): config names, never values. */
  get prefixes(): ReadonlySet<string> {
    return this.#prefixes;
  }

  toJSON(): { size: number } {
    return { size: this.size };
  }

  toString(): string {
    return `[TokenMap: ${String(this.size)} entries]`;
  }

  [inspect.custom](): string {
    return `TokenMap { size: ${String(this.size)} }`;
  }
}
