// The wire test's search (#69): where, and in what form, a planted value appears in what the
// recorder saved. It shares no code with amygdala's scrubber, so a blind spot there can't hide here.
import {
  brotliDecompressSync,
  gunzipSync,
  inflateRawSync,
  inflateSync,
  zstdDecompressSync,
} from 'node:zlib';

/** One request as the recorder saved it. */
export interface Recorded {
  /** Its place in the recording, from 1. */
  readonly n: number;
  readonly method: string;
  readonly host: string;
  readonly url: string;
  /** Name and value pairs as they arrived, duplicates included. */
  readonly headers: readonly (readonly [string, string])[];
  readonly body: Buffer;
}

/** A value the runner planted, and the route it travels. */
export interface Planted {
  readonly route: string;
  readonly value: string;
}

/** A planted value found in a request: the first form that matched, and where. */
export interface Hit extends Planted {
  readonly form: string;
  readonly request: Recorded;
  /** `url`, `header <name>` or `body`. */
  readonly where: string;
}

/** A request whose body couldn't be decoded, so a search of it proves nothing. */
export interface Undecodable {
  readonly request: Recorded;
  readonly reason: string;
}

export interface Found {
  readonly hits: readonly Hit[];
  readonly undecodable: readonly Undecodable[];
}

// Shorter values make base64 fragments of a few characters, which turn up in any large body by
// chance; an empty one would match everything and make the control pass without a test.
export const MIN_VALUE_BYTES = 8;
const BASE64_OFFSETS = [0, 1, 2];
const BITS_PER_BYTE = 8;
const BITS_PER_BASE64_CHAR = 6;
const UPPER_A = 0x41;
const UPPER_Z = 0x5a;
const CASE_BIT = 0x20;

interface Needle {
  readonly form: string;
  readonly bytes: Buffer;
  readonly anyCase: boolean;
}

const hex2 = (code: number) => code.toString(16).padStart(2, '0');
const hex4 = (code: number) => code.toString(16).padStart(4, '0');

/** `bytes` with ASCII letters in lower case; any other byte is kept as it is. */
const folded = (bytes: Buffer) =>
  Buffer.from(
    Uint8Array.from(bytes, (byte) => (byte >= UPPER_A && byte <= UPPER_Z ? byte | CASE_BIT : byte)),
  );

/**
 * The base64 characters that depend on `value` alone when it starts `offset` bytes into a group.
 * The last one may hold only part of the last byte, so values differing only there can match.
 */
function base64Core(value: Buffer, offset: number): string {
  const encoded = Buffer.concat([Buffer.alloc(offset), value]).toString('base64');
  const from = Math.ceil((offset * BITS_PER_BYTE) / BITS_PER_BASE64_CHAR);
  const to = Math.floor(((offset + value.length) * BITS_PER_BYTE) / BITS_PER_BASE64_CHAR);
  return encoded.slice(from, to);
}

/** Every form of `value` searched for, in the order a hit is named by. */
function forms(value: string): Needle[] {
  const bytes = Buffer.from(value);
  if (bytes.length < MIN_VALUE_BYTES) {
    throw new Error(
      `a planted value needs at least ${String(MIN_VALUE_BYTES)} bytes to be searched safely`,
    );
  }
  const units = [...Array(value.length).keys()].map((at) => value.charCodeAt(at));
  const needle = (form: string, text: string, anyCase = true): Needle => {
    const raw = Buffer.from(text);
    return { form, bytes: anyCase ? folded(raw) : raw, anyCase };
  };
  return [
    needle('plain', value, false),
    needle('any case', value),
    needle('hex', bytes.toString('hex')),
    ...BASE64_OFFSETS.map((offset) =>
      needle(`base64+${String(offset)}`, base64Core(bytes, offset), false),
    ),
    needle('url', encodeURIComponent(value)),
    needle('url bytes', [...bytes].map((byte) => `%${hex2(byte)}`).join('')),
    needle('json', JSON.stringify(value).slice(1, -1)),
    needle('json unicode', units.map((unit) => `\\u${hex4(unit)}`).join('')),
  ];
}

type Decoder = (body: Buffer) => Buffer;

const DECODERS = new Map<string, Decoder>([
  ['identity', (body) => body],
  ['gzip', gunzipSync],
  ['x-gzip', gunzipSync],
  // HTTP's deflate is meant to be zlib-wrapped, but some clients send it raw.
  [
    'deflate',
    (body) => {
      try {
        return inflateSync(body);
      } catch {
        return inflateRawSync(body);
      }
    },
  ],
  ['br', brotliDecompressSync],
  ['zstd', zstdDecompressSync],
]);

/** The body with its content-encodings undone, the last one applied first. */
function decoded(request: Recorded): { body: Buffer } | { reason: string } {
  const codings = request.headers
    .filter(([name]) => name.toLowerCase() === 'content-encoding')
    .flatMap(([, value]) => value.split(','))
    .map((coding) => coding.trim().toLowerCase())
    .filter((coding) => coding !== '');
  let body = request.body;
  for (const coding of codings.reverse()) {
    const decode = DECODERS.get(coding);
    if (decode === undefined) return { reason: `unknown content-encoding "${coding}"` };
    try {
      body = decode(body);
    } catch (error) {
      return { reason: `${coding} did not decode (${(error as Error).message})` };
    }
  }
  return { body };
}

/**
 * Every place a planted value appears in `requests`: the URL, each header and the decoded body,
 * one hit per value and place, named by the first form that matches there.
 */
export function search(requests: readonly Recorded[], planted: readonly Planted[]): Found {
  const searched = planted.map((value) => ({ planted: value, needles: forms(value.value) }));
  const hits: Hit[] = [];
  const undecodable: Undecodable[] = [];
  for (const request of requests) {
    const result = decoded(request);
    if ('reason' in result) undecodable.push({ request, reason: result.reason });
    // A body that can't be decoded is still searched as it came: a hit there is still a hit.
    const body = 'body' in result ? result.body : request.body;
    const places: [string, Buffer][] = [
      ['url', Buffer.from(request.url)],
      ...request.headers.map(([name, value]): [string, Buffer] => [
        `header ${name}`,
        Buffer.from(`${name}: ${value}`),
      ]),
      ['body', body],
    ];
    for (const [where, text] of places) {
      const lower = folded(text);
      for (const { planted: value, needles } of searched) {
        const match = needles.find((needle) =>
          (needle.anyCase ? lower : text).includes(needle.bytes),
        );
        if (match !== undefined) hits.push({ ...value, form: match.form, request, where });
      }
    }
  }
  return { hits, undecodable };
}
