import { Buffer } from 'node:buffer';
import type { Detector, Span } from '../engine/detector.ts';

/** A shorter value would turn up in ordinary text and garble it, so the start is refused. */
export const MIN_SECRET_CHARS = 8;
/** Base64 packs 3 bytes into 4 characters, so a value inside a longer string sits at one of 3 offsets. */
const OFFSETS = [0, 1, 2];

/** One secret: the Keychain item's name, which keys its placeholder, and its value. */
export interface Secret {
  readonly name: string;
  readonly value: string;
}

const escapeRegExp = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

/**
 * The base64 characters of `bytes` that depend on them alone when they sit `offset` bytes into a
 * longer string: the edge characters, which mix in a neighbour's bits, are left out.
 */
function core(bytes: Buffer, offset: number, alphabet: 'base64' | 'base64url'): string {
  const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString(alphabet);
  return encoded.slice(Math.ceil((offset * 4) / 3), Math.floor(((offset + bytes.length) * 4) / 3));
}

/** The case-sensitive text forms of `value`, longest first (decision 46). */
export function secretForms(value: string): readonly string[] {
  const bytes = Buffer.from(value, 'utf8');
  const base64 = bytes.toString('base64');
  const base64url = bytes.toString('base64url');
  const encoded = [
    base64,
    base64.replace(/=+$/, ''),
    base64url,
    ...OFFSETS.flatMap((offset) => [
      core(bytes, offset, 'base64'),
      core(bytes, offset, 'base64url'),
    ]),
  ];
  const forms = [
    value,
    encodeURIComponent(value),
    JSON.stringify(value).slice(1, -1),
    ...encoded,
    // JSON writers may escape "/" in a base64 string.
    ...encoded.filter((form) => form.includes('/')).map((form) => form.replaceAll('/', '\\/')),
  ];
  return [...new Set(forms)].sort((a, b) => b.length - a.length);
}

const searchesFor = (secrets: readonly Secret[]) =>
  secrets.flatMap(({ name, value }) => [
    { name, regex: new RegExp(secretForms(value).map(escapeRegExp).join('|'), 'g') },
    { name, regex: new RegExp(Buffer.from(value, 'utf8').toString('hex'), 'gi') },
  ]);

/**
 * Finds listed secrets in any of their text forms; hex in any letter case. `secrets` and
 * `revision` let a reload swap them while running (#134): the searches are rebuilt when the
 * revision moves, and the same revision tells the scanner to drop its cache (#127).
 */
export function createSecretDetector(options: {
  readonly name: string;
  readonly prefix: string;
  readonly secrets: () => readonly Secret[];
  readonly revision: () => number;
}): Detector {
  let builtFor = options.revision();
  let searches = searchesFor(options.secrets());
  return {
    name: `secret:${options.name}`,
    prefix: options.prefix,
    revision: options.revision,
    find(text: string): readonly Span[] {
      if (options.revision() !== builtFor) {
        builtFor = options.revision();
        searches = searchesFor(options.secrets());
      }
      const found = searches.flatMap(({ name, regex }) =>
        [...text.matchAll(regex)].map((match) => ({
          start: match.index,
          end: match.index + match[0].length,
          canonical: name,
        })),
      );
      found.sort((a, b) => a.start - b.start || b.end - a.end);
      // Spans never overlap: the earliest, longest one claims its text.
      const spans: Span[] = [];
      for (const span of found) {
        if (span.start >= (spans.at(-1)?.end ?? 0)) spans.push(span);
      }
      return spans;
    },
  };
}
