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
  /** Where the off-run must find it (matched against a hit's `where`); anywhere when left out. */
  readonly place?: RegExp;
  /** Sent only when Claude Code resends the whole conversation, never in thread mode. */
  readonly fullHistoryOnly?: boolean;
  /** The on-run must show a placeholder at `place` too, proof the route happened there (#120). */
  readonly placeholderInOnRun?: boolean;
}

/** A planted value found in a request: the first form that matched, and where. */
export interface Hit extends Planted {
  readonly form: string;
  readonly request: Recorded;
  /**
   * `url`, `header <name>` or `body`; in a messages request, the part instead: a top-level key,
   * or `messages[i] <role> <block>`, prefixed `subagent ` when a subagent sent it.
   */
  readonly where: string;
}

/** Thread mode sends only what is new; full-history mode resends the whole conversation. */
export type Mode = 'thread' | 'full-history' | 'no model requests';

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
// Claude Code marks a subagent's requests with this header, and context it adds with this tag.
const AGENT_HEADER = 'x-claude-code-agent-id';
const SYSTEM_REMINDER = '<system-reminder>';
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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** `body` as JSON, or undefined when it isn't. */
function json(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    return undefined;
  }
}

/** A block's name in a place: its type, with the tool it ran or a system reminder it holds. */
function blockName(block: unknown, tools: ReadonlyMap<string, string>): string {
  if (!isRecord(block)) return 'content';
  if (block.type === 'tool_result') {
    return `tool_result(${tools.get(String(block.tool_use_id)) ?? 'unknown tool'})`;
  }
  if (block.type === 'tool_use') return `tool_use(${String(block.name)})`;
  const reminder = typeof block.text === 'string' && block.text.includes(SYSTEM_REMINDER);
  return `${String(block.type)}${reminder ? ' (system-reminder)' : ''}`;
}

/**
 * A messages request cut into named parts, each serialized on its own: the top-level keys, then
 * every block of every message. Undefined for any other body.
 */
function messageParts(body: Buffer, request: Recorded): [string, Buffer][] | undefined {
  const parsed = json(body);
  if (!isRecord(parsed) || !Array.isArray(parsed.messages)) return undefined;
  const tag = request.headers.some(([name]) => name.toLowerCase() === AGENT_HEADER)
    ? 'subagent '
    : '';
  const parts: [string, Buffer][] = Object.entries(parsed)
    .filter(([key]) => key !== 'messages')
    .map(([key, value]) => [`${tag}${key}`, Buffer.from(JSON.stringify(value))]);
  // A tool_result names its tool only through the tool_use before it, in this request or not at all.
  const tools = new Map<string, string>();
  parsed.messages.forEach((message: unknown, at) => {
    const role = isRecord(message) ? String(message.role) : 'unknown';
    const content = isRecord(message) ? message.content : message;
    const blocks = Array.isArray(content) ? content : [content];
    for (const block of blocks) {
      if (isRecord(block) && block.type === 'tool_use')
        tools.set(String(block.id), String(block.name));
      const name = typeof block === 'string' ? 'text' : blockName(block, tools);
      parts.push([
        `${tag}messages[${String(at)}] ${role} ${name}`,
        Buffer.from(JSON.stringify(block)),
      ]);
    }
  });
  return parts;
}

type Searched = { planted: Planted; needles: Needle[] }[];

/** The first form of each planted value in `text`. */
function matches(text: Buffer, searched: Searched): { planted: Planted; form: string }[] {
  const lower = folded(text);
  return searched.flatMap(({ planted, needles }) => {
    const match = needles.find((needle) => (needle.anyCase ? lower : text).includes(needle.bytes));
    return match === undefined ? [] : [{ planted, form: match.form }];
  });
}

/** What a placeholder looks like (prefix, "_", lower-case base32), defined here, not by amygdala. */
export const PLACEHOLDER_SHAPE = /\b[A-Z][A-Z0-9]*_[a-z2-7]{6,}\b/;

/** Whether a part of a messages request named like `place` holds a placeholder (#120). */
export function placeholderAt(requests: readonly Recorded[], place: RegExp): boolean {
  return requests.some((request) => {
    const result = decoded(request);
    const body = 'body' in result ? result.body : request.body;
    return (messageParts(body, request) ?? []).some(
      ([where, text]) => place.test(where) && PLACEHOLDER_SHAPE.test(text.toString('utf8')),
    );
  });
}

/**
 * Every place a planted value appears in `requests`: the URL, each header and the decoded body
 * (a messages request part by part), one hit per value and place, named by the first form that
 * matches there.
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
    const parts = messageParts(body, request);
    const places: [string, Buffer][] = [
      ['url', Buffer.from(request.url)],
      ...request.headers.map(([name, value]): [string, Buffer] => [
        `header ${name}`,
        Buffer.from(`${name}: ${value}`),
      ]),
      ...(parts ?? [['body', body]]),
    ];
    const inBody = new Set<Planted>();
    for (const [where, text] of places) {
      for (const match of matches(text, searched)) {
        hits.push({ ...match.planted, form: match.form, request, where });
        if (where !== 'url' && !where.startsWith('header ')) inBody.add(match.planted);
      }
    }
    // A form that only the raw body holds (split across parts, say) is still a hit.
    if (parts !== undefined) {
      for (const match of matches(body, searched)) {
        if (!inBody.has(match.planted)) {
          hits.push({ ...match.planted, form: match.form, request, where: 'body' });
        }
      }
    }
  }
  return { hits, undecodable };
}

/** How a run's Claude Code sent its conversation: thread mode when any request names a thread. */
export function modeOf(requests: readonly Recorded[]): Mode {
  const bodies = requests.map((request) => {
    const result = decoded(request);
    return json('body' in result ? result.body : request.body);
  });
  const model = bodies.filter((body) => isRecord(body) && Array.isArray(body.messages));
  if (model.length === 0) return 'no model requests';
  return model.some((body) => isRecord(body) && body.thread !== undefined)
    ? 'thread'
    : 'full-history';
}
