// A7 (#88): a recorded reply carrying placeholders reaches Claude Code restored, however the
// network cuts it. Rows are the issue's.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterEach, describe, expect, test } from 'vitest';
import { RequestTokenizer } from '../src/engine/request.ts';
import { TokenMap } from '../src/engine/token-map.ts';
import { restoringChunks } from '../src/reply.ts';
import { createScrubber } from '../src/scrub.ts';
import {
  call,
  cleanup,
  CUSTOMER,
  DETECTORS,
  KEY,
  localForwarder,
  proxyWith,
  upstream,
} from './harness.ts';

afterEach(cleanup);

const ROOT = join(import.meta.dirname, 'fixtures', 'claude-code');
const SCENARIOS = readdirSync(ROOT);
const ID_PATTERN = /CUST-\d{4,}/g;
// The fields of a delta whose text is restored: a reply's text, and a tool call's arguments.
const RESTORED_FIELDS = new Set(['text', 'partial_json']);
const PLANTED = 'CUST-0099';
// The planted ID sits beside a two-byte character, so some cut lands inside a character.
const BESIDE = 'é ';
const LOCAL_CUTS = 40;
const RANDOM_RUNS = 40;

const recorded = (name: string) => readFileSync(join(ROOT, name, 'response.sse'), 'utf8');
const requestOf = (name: string): unknown =>
  JSON.parse(readFileSync(join(ROOT, name, 'request.json'), 'utf8'));
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

interface Event {
  readonly name: string;
  readonly data: Record<string, unknown>;
}

/** A recorded stream's events: `event:` and `data:` lines, one blank line between events. */
function parse(sse: string): Event[] {
  return sse
    .split(/\n\n+/)
    .map((block) => block.split('\n'))
    .flatMap((lines) => {
      const name = lines.find((line) => line.startsWith('event: '))?.slice('event: '.length);
      const data = lines.find((line) => line.startsWith('data: '))?.slice('data: '.length);
      if (name === undefined || data === undefined) return [];
      const parsed: unknown = JSON.parse(data);
      return isRecord(parsed) ? [{ name, data: parsed }] : [];
    });
}

const serialize = (events: readonly Event[]) =>
  events.map(({ name, data }) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join('');

/** What Claude Code shows: each block's deltas joined, by field, and every other event in order. */
function content(sse: string) {
  const others: string[] = [];
  const blocks: Record<string, string> = {};
  for (const { data } of parse(sse)) {
    if (data.type !== 'content_block_delta' || !isRecord(data.delta)) {
      others.push(JSON.stringify(data));
      continue;
    }
    for (const [field, value] of Object.entries(data.delta)) {
      if (field === 'type' || typeof value !== 'string') continue;
      const key = `${String(data.index)} ${field}`;
      blocks[key] = (blocks[key] ?? '') + value;
    }
  }
  return { others, blocks };
}

/** A change to a block's joined text: the new text, and where each changed span went. */
interface Edit {
  readonly text: string;
  readonly spans: readonly { start: number; end: number; newStart: number; newEnd: number }[];
}

/**
 * The stream with each restorable block's joined text changed by `edit`, its delta boundaries
 * kept where they fell; a boundary inside a changed span lands at the same share of the new one.
 */
function editBlocks(sse: string, edit: (text: string, key: string) => Edit): string {
  const events = parse(sse);
  const groups = new Map<string, { delta: Record<string, unknown>; field: string }[]>();
  for (const { data } of events) {
    if (data.type !== 'content_block_delta' || !isRecord(data.delta)) continue;
    for (const field of Object.keys(data.delta)) {
      if (!RESTORED_FIELDS.has(field)) continue;
      const key = `${String(data.index)} ${field}`;
      groups.set(key, [...(groups.get(key) ?? []), { delta: data.delta, field }]);
    }
  }
  for (const [key, parts] of groups) {
    const values = parts.map(({ delta, field }) => String(delta[field]));
    const { text, spans } = edit(values.join(''), key);
    const at = (position: number) => {
      let shift = 0;
      for (const span of spans) {
        // An insertion moves a boundary at its own position; a replacement moves those after it.
        if (span.end === span.start ? position < span.start : position <= span.start) break;
        if (position >= span.end) {
          shift = span.newEnd - span.end;
          continue;
        }
        const share = (position - span.start) / (span.end - span.start);
        return span.newStart + Math.round(share * (span.newEnd - span.newStart));
      }
      return position + shift;
    };
    let offset = 0;
    parts.forEach(({ delta, field }, index) => {
      const start = at(offset);
      offset += values[index]?.length ?? 0;
      delta[field] = text.slice(start, index === parts.length - 1 ? text.length : at(offset));
    });
  }
  return serialize(events);
}

/** Every ID replaced by its placeholder, the way Anthropic answers a tokenized request. */
const withPlaceholders = (sse: string, placeholders: ReadonlyMap<string, string>) =>
  editBlocks(sse, (text) => {
    const spans: Edit['spans'][number][] = [];
    let out = '';
    let last = 0;
    for (const match of text.matchAll(ID_PATTERN)) {
      const placeholder = placeholders.get(match[0]);
      if (placeholder === undefined) continue;
      out += text.slice(last, match.index);
      spans.push({
        start: match.index,
        end: match.index + match[0].length,
        newStart: out.length,
        newEnd: out.length + placeholder.length,
      });
      out += placeholder;
      last = match.index + match[0].length;
    }
    return { text: out + text.slice(last), spans };
  });

/** `text` inserted into block `key` at `at`, the other blocks unchanged. */
const inserting = (sse: string, key: string, at: number, text: string) =>
  editBlocks(sse, (joined, block) =>
    block !== key
      ? { text: joined, spans: [] }
      : {
          text: joined.slice(0, at) + text + joined.slice(at),
          spans: [{ start: at, end: at, newStart: at, newEnd: at + text.length }],
        },
  );

/** `sse` restored through the production chain, sent in pieces cut at `cuts` (byte offsets). */
function restored(sse: string, map: TokenMap, cuts: readonly number[]): string {
  const bytes = Buffer.from(sse);
  const points = [...new Set(cuts.map((cut) => Math.min(cut, bytes.length)))].sort((a, b) => a - b);
  const chunks = restoringChunks(map);
  let out = '';
  let from = 0;
  for (const point of [...points, bytes.length]) {
    out += chunks.push(bytes.subarray(from, point));
    from = point;
  }
  return out + chunks.end();
}

const everyByte = (sse: string) => [...Array(Buffer.byteLength(sse)).keys()];

/** read-tool-reply's request tokenized, and its reply as Anthropic would send it back. */
function replayed() {
  const map = new TokenMap(KEY);
  new RequestTokenizer(DETECTORS, map).tokenize(requestOf('read-tool-reply'));
  const original = recorded('read-tool-reply');
  const ids = [...new Set(content(original).blocks['1 text']?.match(ID_PATTERN) ?? [])];
  const placeholders = new Map(ids.map((id) => [id, map.issue(CUSTOMER, 'CUST', id, id)]));
  return { map, original, placeholders, sent: withPlaceholders(original, placeholders) };
}

describe('replaying a recorded reply with placeholders', () => {
  test('restores read-tool-reply whole to its original content (1)', () => {
    // Arrange
    const { map, original, placeholders, sent } = replayed();

    // Act
    const out = restored(sent, map, []);

    // Assert: the reply was sent in placeholders, and Claude Code gets the recording back.
    expect([...placeholders.keys()].sort()).toEqual(['CUST-0001', 'CUST-0002', 'CUST-0003']);
    expect(sent).not.toMatch(ID_PATTERN);
    expect(content(out)).toEqual(content(original));
  });

  test('restores it the same when cut into two chunks at every byte position (2)', () => {
    const { map, original, sent } = replayed();
    const expected = content(original);
    for (const cut of everyByte(sent)) {
      expect(content(restored(sent, map, [cut]))).toEqual(expected);
    }
  });

  test('restores each placeholder the same, split across two deltas at every position (2)', () => {
    // Arrange: the text block re-sent as two deltas, the cut moving through each placeholder.
    const { map, original, placeholders, sent } = replayed();
    const text = content(sent).blocks['1 text'] ?? '';
    const expected = content(original);

    // Act and assert
    for (const placeholder of placeholders.values()) {
      const start = text.indexOf(placeholder);
      for (let at = start; at <= start + placeholder.length; at += 1) {
        const split = parse(sent);
        const deltas = split.filter(
          ({ data }) => data.type === 'content_block_delta' && data.index === 1,
        );
        const first = deltas[0];
        const rest = new Set(deltas.slice(1));
        if (first === undefined || !isRecord(first.data.delta)) throw new Error('no text delta');
        first.data.delta.text = text.slice(0, at);
        const second = {
          name: first.name,
          data: { ...first.data, delta: { ...first.data.delta, text: text.slice(at) } },
        };
        const events = split.flatMap((event) =>
          event === first ? [first, second] : rest.has(event) ? [] : [event],
        );
        expect(content(restored(serialize(events), map, []))).toEqual(expected);
      }
    }
  });

  test('restores it the same at random cuts, one byte per chunk included (3)', () => {
    const { map, original, sent } = replayed();
    const expected = content(original);
    expect(content(restored(sent, map, everyByte(sent)))).toEqual(expected);
    fc.assert(
      fc.property(fc.array(fc.nat({ max: Buffer.byteLength(sent) }), { maxLength: 60 }), (cuts) => {
        expect(content(restored(sent, map, cuts))).toEqual(expected);
      }),
      { numRuns: RANDOM_RUNS },
    );
  });

  test.each(SCENARIOS)(
    'restores a placeholder planted beside a multi-byte character in %s, at every nearby cut (4)',
    (name) => {
      // Arrange: the planted ID in the first text, or else inside the first tool argument's value.
      const original = recorded(name);
      const blocks = content(original).blocks;
      const key =
        Object.keys(blocks).find((block) => block.endsWith(' text')) ??
        Object.keys(blocks).find((block) => block.endsWith(' partial_json'));
      if (key === undefined) throw new Error(`${name} has no text or tool arguments`);
      const joined = blocks[key] ?? '';
      const at = key.endsWith(' text') ? Math.floor(joined.length / 2) : joined.indexOf('":"') + 3;
      const map = new TokenMap(KEY);
      const placeholder = map.issue(CUSTOMER, 'CUST', PLANTED, PLANTED);
      const sent = inserting(original, key, at, `${BESIDE}${placeholder}`);
      const expected = content(inserting(original, key, at, `${BESIDE}${PLANTED}`));
      const where = Buffer.from(sent).indexOf(placeholder);

      // Act and assert: one byte per chunk, every cut near the planted text, and random cuts.
      expect(content(restored(sent, map, everyByte(sent)))).toEqual(expected);
      for (let cut = where - LOCAL_CUTS; cut <= where + placeholder.length + LOCAL_CUTS; cut += 1) {
        expect(content(restored(sent, map, [Math.max(cut, 0)]))).toEqual(expected);
      }
      fc.assert(
        fc.property(
          fc.array(fc.nat({ max: Buffer.byteLength(sent) }), { maxLength: 30 }),
          (cuts) => {
            expect(content(restored(sent, map, cuts))).toEqual(expected);
          },
        ),
        { numRuns: RANDOM_RUNS },
      );
    },
  );

  test('passes on a placeholder cut short when the connection drops mid-block (6)', () => {
    // Arrange: the text block re-sent as two deltas, the first ending halfway through the last
    // placeholder, and nothing after it: no block stop, no message stop.
    const { map, placeholders, sent } = replayed();
    const text = content(sent).blocks['1 text'] ?? '';
    const last = [...placeholders.values()].sort((a, b) => text.indexOf(b) - text.indexOf(a))[0];
    if (last === undefined) throw new Error('no placeholder');
    const at = text.indexOf(last) + Math.floor(last.length / 2);
    const events = parse(sent);
    const first = events.findIndex(
      ({ data }) => data.type === 'content_block_delta' && data.index === 1,
    );
    const cut = events.slice(0, first + 1);
    const delta = cut[first]?.data.delta;
    if (!isRecord(delta)) throw new Error('no text delta');
    delta.text = text.slice(0, at);
    // What arrived, with every whole placeholder restored and the half one as it came.
    let arrived = text.slice(0, at);
    for (const [id, placeholder] of placeholders) arrived = arrived.replaceAll(placeholder, id);
    const expected = structuredClone(cut);
    const expectedDelta = expected[first]?.data.delta;
    if (!isRecord(expectedDelta)) throw new Error('no text delta');
    expectedDelta.text = arrived;

    // Act
    const out = restored(serialize(cut), map, []);

    // Assert
    expect(arrived.endsWith(last.slice(0, Math.floor(last.length / 2)))).toBe(true);
    expect(content(out)).toEqual(content(serialize(expected)));
  });

  test('restores read-tool-reply through the real proxy, one byte per chunk (5)', async () => {
    // Arrange: the scrubber tokenizes the recorded request; the upstream answers in placeholders.
    const { original, sent } = replayed();
    const bytes = Buffer.from(sent);
    const up = await upstream((request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const byte of bytes) response.write(Buffer.from([byte]));
      response.end();
    });
    const { port } = await proxyWith(
      createScrubber({
        key: KEY,
        detectors: DETECTORS,
        forward: localForwarder(up.port),
        report: () => undefined,
      }),
    );

    // Act
    const { body } = await call(port, { body: requestOf('read-tool-reply') as object });

    // Assert: the request reached the upstream in placeholders, and the reply came back whole.
    expect(up.seen[0]?.body.toString()).not.toMatch(ID_PATTERN);
    expect(content(body.toString())).toEqual(content(original));
  });
});
