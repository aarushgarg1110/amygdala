import net from 'node:net';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { CONTROL_SOCKET } from './control.ts';
import { isRecord } from './engine/stream.ts';
import { PLACEHOLDER_CANDIDATE } from './engine/tokenize.ts';
import type { WatchDelta, WatchRequest } from './providers/types.ts';
import type { Decision } from './scrub.ts';

/** Drop a stalled watcher rather than backpressuring live proxy traffic (#157). */
export const MAX_WATCHER_BUFFER_BYTES = 1024 * 1024;
/** Bounded in-memory ring buffer for `amygdala watch --since/--last` (RAM only, never disk). */
export const MAX_WATCH_HISTORY_BYTES = 8 * 1024 * 1024;
export const MAX_WATCH_HISTORY_EVENTS = 2_000;
/** Generous per-block character cap: preserves real prompts/hooks/tool output while bounding blobs. */
export const MAX_BLOCK_CHARS = 16_000;
const MAX_TRACKED_REQUESTS = 256;
const TURN_RULE_WIDTH = 74;
const DURATION_UNITS: Readonly<Record<string, number>> = { s: 1_000, m: 60_000, h: 3_600_000 };

/** Parses a short duration like `30s`, `5m`, or `1h` into milliseconds, or undefined if invalid. */
export function parseDurationMs(spec: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)(s|m|h)$/.exec(spec.trim());
  if (match === null) return undefined;
  const amount = Number(match[1]);
  const unit = DURATION_UNITS[match[2] ?? ''];
  if (!Number.isFinite(amount) || amount <= 0 || unit === undefined) return undefined;
  return Math.round(amount * unit);
}

/** One NDJSON event pushed from `serve` to connected `amygdala watch` clients (placeholders only). */
export type WatchEvent =
  | {
      readonly type: 'out';
      readonly id: number;
      readonly time: string;
      readonly provider?: string;
      readonly model: boolean;
      readonly decision: Decision;
      readonly request?: WatchRequest;
    }
  | {
      readonly type: 'in-start';
      readonly id: number;
      readonly time: string;
      readonly provider: string;
      readonly host: string;
      readonly path: string;
    }
  | {
      readonly type: 'in-delta';
      readonly id: number;
      readonly provider: string;
      readonly delta: WatchDelta;
    }
  | {
      readonly type: 'in-end';
      readonly id: number;
      readonly time: string;
      readonly provider: string;
    };

/** Minimal socket surface needed by WatchHub so unit tests can drive it without OS sockets. */
export interface WatchSink {
  readonly writableLength: number;
  write(chunk: string): boolean;
  destroy(): void;
  on(event: 'close' | 'error', listener: () => void): unknown;
}

export interface WatchHistoryQuery {
  readonly sinceMs?: number;
  readonly last?: number;
}

export interface WatchHubOptions {
  readonly maxBufferBytes?: number;
  readonly maxHistoryBytes?: number;
  readonly maxHistoryEvents?: number;
}

/** Fan-out broadcaster on `control.sock` with optional bounded in-memory ring buffer. */
export interface WatchHub {
  hasWatchers(): boolean;
  add(sink: WatchSink): void;
  emit(event: WatchEvent): void;
  snapshot(query?: WatchHistoryQuery): readonly string[];
  closeAll(): void;
}

interface HistoryEntry {
  readonly timeMs: number;
  readonly line: string;
  readonly bytes: number;
}

export function createWatchHub(
  options: number | WatchHubOptions = MAX_WATCHER_BUFFER_BYTES,
): WatchHub {
  const maxBufferBytes =
    typeof options === 'number' ? options : (options.maxBufferBytes ?? MAX_WATCHER_BUFFER_BYTES);
  const maxHistoryBytes = typeof options === 'number' ? 0 : (options.maxHistoryBytes ?? 0);
  const maxHistoryEvents =
    typeof options === 'number' ? 0 : (options.maxHistoryEvents ?? MAX_WATCH_HISTORY_EVENTS);
  const recordHistory = maxHistoryBytes > 0 && maxHistoryEvents > 0;
  const sinks = new Set<WatchSink>();
  const history: HistoryEntry[] = [];
  let historyBytes = 0;
  let lastTimeMs = 0;

  const drop = (sink: WatchSink) => {
    sinks.delete(sink);
    sink.destroy();
  };

  const eventTimeMs = (event: WatchEvent): number => {
    if ('time' in event) {
      const parsed = Date.parse(event.time);
      if (!Number.isNaN(parsed)) {
        lastTimeMs = parsed;
        return parsed;
      }
    }
    return lastTimeMs;
  };

  return {
    hasWatchers: () => sinks.size > 0 || recordHistory,
    add: (sink) => {
      sinks.add(sink);
      const remove = () => {
        sinks.delete(sink);
      };
      sink.on('close', remove);
      sink.on('error', () => {
        drop(sink);
      });
    },
    emit: (event) => {
      if (sinks.size === 0 && !recordHistory) return;
      const line = `${JSON.stringify(event)}\n`;
      if (recordHistory) {
        const bytes = Buffer.byteLength(line, 'utf8');
        if (bytes <= maxHistoryBytes) {
          history.push({ timeMs: eventTimeMs(event), line, bytes });
          historyBytes += bytes;
          while (history.length > maxHistoryEvents || historyBytes > maxHistoryBytes) {
            const evicted = history.shift();
            if (evicted !== undefined) historyBytes -= evicted.bytes;
          }
        }
      }
      for (const sink of [...sinks]) {
        if (sink.writableLength > maxBufferBytes) {
          drop(sink);
          continue;
        }
        try {
          sink.write(line);
        } catch {
          drop(sink);
        }
      }
    },
    snapshot: (query = {}) => {
      if (query.sinceMs === undefined && query.last === undefined) return [];
      const filtered =
        query.sinceMs === undefined
          ? history
          : history.filter((entry) => entry.timeMs >= (query.sinceMs ?? 0));
      const sliced =
        query.last !== undefined && query.last < filtered.length
          ? filtered.slice(-query.last)
          : filtered;
      return sliced.map((entry) => entry.line);
    },
    closeAll: () => {
      for (const sink of [...sinks]) drop(sink);
    },
  };
}

export interface WatchFilter {
  readonly provider?: string;
  readonly modelOnly?: boolean;
  readonly color?: boolean;
  /** Per-block character cap (defaults to MAX_BLOCK_CHARS). */
  readonly maxBlockChars?: number;
}

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

const isDecision = (value: unknown): value is Decision =>
  isRecord(value) &&
  typeof value.host === 'string' &&
  typeof value.method === 'string' &&
  typeof value.path === 'string' &&
  (value.action === 'forwarded' || value.action === 'tokenized' || value.action === 'blocked') &&
  isRecord(value.hits);

const isWatchRequest = (value: unknown): value is WatchRequest => {
  if (!isRecord(value)) return false;
  if (value.kind !== 'user' && value.kind !== 'tool_result' && value.kind !== 'internal') {
    return false;
  }
  if (value.label !== undefined && typeof value.label !== 'string') return false;
  if (value.text !== undefined && typeof value.text !== 'string') return false;
  if (value.hooks !== undefined && !isStringArray(value.hooks)) return false;
  if (value.toolResults !== undefined && !isStringArray(value.toolResults)) return false;
  return true;
};

const isWatchDelta = (value: unknown): value is WatchDelta => {
  if (!isRecord(value) || typeof value.kind !== 'string') return false;
  if (value.kind === 'thinking') return true;
  if (value.kind === 'tool_start') return typeof value.name === 'string';
  if (value.kind === 'text' || value.kind === 'tool_args') return typeof value.text === 'string';
  return false;
};

/** Parses one NDJSON line from the proxy watch stream, returning undefined for non-events. */
export function parseWatchEvent(line: string): WatchEvent | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || typeof value.type !== 'string' || typeof value.id !== 'number') {
    return undefined;
  }
  if (
    value.type === 'out' &&
    typeof value.time === 'string' &&
    typeof value.model === 'boolean' &&
    isDecision(value.decision)
  ) {
    return {
      type: 'out',
      id: value.id,
      time: value.time,
      ...(typeof value.provider === 'string' ? { provider: value.provider } : {}),
      model: value.model,
      decision: value.decision,
      ...(isWatchRequest(value.request) ? { request: value.request } : {}),
    };
  }
  if (
    value.type === 'in-start' &&
    typeof value.time === 'string' &&
    typeof value.provider === 'string' &&
    typeof value.host === 'string' &&
    typeof value.path === 'string'
  ) {
    return {
      type: 'in-start',
      id: value.id,
      time: value.time,
      provider: value.provider,
      host: value.host,
      path: value.path,
    };
  }
  if (
    value.type === 'in-delta' &&
    typeof value.provider === 'string' &&
    isWatchDelta(value.delta)
  ) {
    return { type: 'in-delta', id: value.id, provider: value.provider, delta: value.delta };
  }
  if (
    value.type === 'in-end' &&
    typeof value.time === 'string' &&
    typeof value.provider === 'string'
  ) {
    return { type: 'in-end', id: value.id, time: value.time, provider: value.provider };
  }
  return undefined;
}

const clockOf = (iso: string): string => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso.slice(11, 19) : date.toTimeString().slice(0, 8);
};

const linesOf = (text: string): readonly string[] => text.split(/\r?\n/);

type ReplyBlock =
  | { readonly kind: 'text'; text: string }
  | { readonly kind: 'tool'; readonly name: string; args: string };

interface InFlightReply {
  readonly time: string;
  readonly provider: string;
  thinking: boolean;
  hasTools: boolean;
  readonly blocks: ReplyBlock[];
}

interface RequestMeta {
  readonly kind: WatchRequest['kind'];
  readonly label?: string;
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export type WatchFormatter = ((event: WatchEvent) => string) & {
  /** Flushes any buffered consecutive-net repeat summary at end of stream. */
  flush(): string;
};

/**
 * Stateful terminal renderer for `amygdala watch` (#157): chat-first vertical rail with turn
 * dividers, highlighted YOU / provider badges, purple tool call+result pairing, blue internal
 * helper rails, and per-request reply assembly so concurrent events never interleave.
 */
export function createWatchFormatter(options: WatchFilter = {}): WatchFormatter {
  const color = options.color !== false;
  const blockLimit = options.maxBlockChars ?? MAX_BLOCK_CHARS;
  const paint = (code: string) => (text: string) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  const dim = paint('2');
  const bold = paint('1');
  const yellow = paint('33;1');
  const cyan = paint('36;1');
  const magenta = paint('35;1');
  const green = paint('32;1');
  const redBg = paint('41;97;1');
  const blue = paint('34;1');
  const gray = paint('90');
  const greenBg = paint('42;30;1');
  const cyanBg = paint('46;30;1');
  const whiteBold = paint('97;1');

  const dimResume = color ? '\x1b[2m' : '';
  const whiteResume = color ? '\x1b[97;1m' : '';
  const magentaResume = color ? '\x1b[35;1m' : '';

  const cap = (text: string): string =>
    text.length > blockLimit ? `${text.slice(0, blockLimit)} …` : text;

  const hi = (text: string, resume = ''): string =>
    text.replace(PLACEHOLDER_CANDIDATE, (match) => `${yellow(match)}${resume}`);

  const formatHits = (hits: Readonly<Record<string, number>>): string =>
    Object.entries(hits)
      .map(([name, count]) => yellow(`${name}=${String(count)}`))
      .join(' ');

  const turnDivider = (turnNum: number, providerLabel: string, clock: string): string => {
    const head = `━━━ TURN ${String(turnNum)} · ${providerLabel.toUpperCase()} · ${clock} `;
    const fill = '━'.repeat(Math.max(4, TURN_RULE_WIDTH - head.length));
    return bold(`${head}${fill}`);
  };

  const formatHooks = (hooks: readonly string[] | undefined): string => {
    if (hooks === undefined || hooks.length === 0) return '';
    let out = '';
    for (const hook of hooks) {
      for (const [i, line] of linesOf(cap(hook)).entries()) {
        const prefix = i === 0 ? 'hook: ' : '      ';
        out += `${gray('│')} ${dim(`${prefix}${hi(line, dimResume)}`)}\n`;
      }
    }
    return out;
  };

  const formatToolResults = (
    results: readonly string[] | undefined,
    hits: Readonly<Record<string, number>>,
  ): string => {
    if (results === undefined || results.length === 0) return '';
    const hitText = formatHits(hits);
    const head =
      hitText.length > 0
        ? `${magenta('│')} ${magenta('result (scrubbed · ')}${hitText}${magenta('):')}\n`
        : `${magenta('│')} ${magenta('result (scrubbed):')}\n`;
    let out = head;
    for (const item of results) {
      for (const line of linesOf(cap(item))) {
        out += `${magenta('│')} ${hi(line)}\n`;
      }
    }
    return out;
  };

  const showProvider = options.provider === undefined;
  const badgeOf = (provider: string | undefined): string =>
    showProvider && provider !== undefined ? `${dim(`[${provider}]`)} ` : '';

  const requestsById = new Map<number, RequestMeta>();
  const inFlight = new Map<number, InFlightReply>();
  let pendingNet:
    | { readonly key: string; readonly summary: string; lastClock: string; repeats: number }
    | undefined;
  let turn = 0;
  let hasOutput = false;

  const flushPendingNet = (): string => {
    if (pendingNet === undefined) return '';
    const { summary, lastClock, repeats } = pendingNet;
    pendingNet = undefined;
    if (repeats === 0) return '';
    return `${gray('│ net')}      ${dim(lastClock)} ${summary} ${dim(`(×${String(repeats)} repeated)`)}\n`;
  };

  const matches = (event: WatchEvent): boolean => {
    if (options.provider !== undefined && event.provider !== options.provider) return false;
    if (options.modelOnly === true && event.type === 'out' && !event.model) return false;
    return true;
  };

  const emitText = (text: string): string => {
    if (text.length === 0) return '';
    const lead = flushPendingNet();
    hasOutput = true;
    return lead + text;
  };

  const emitNetLine = (key: string, clock: string, summary: string, line: string): string => {
    if (pendingNet?.key === key) {
      pendingNet.repeats += 1;
      pendingNet.lastClock = clock;
      return '';
    }
    const prior = flushPendingNet();
    pendingNet = { key, summary, lastClock: clock, repeats: 0 };
    hasOutput = true;
    return prior + line;
  };

  const renderOutbound = (event: Extract<WatchEvent, { type: 'out' }>): string => {
    const { decision } = event;
    const clock = clockOf(event.time);
    const hitText = formatHits(decision.hits);
    const hitSuffix = hitText.length > 0 ? ` ${hitText}` : '';

    if (decision.action === 'blocked') {
      const reason = decision.reason === undefined ? '' : ` ${dim(`(${decision.reason})`)}`;
      const summary = `${badgeOf(event.provider)}${redBg(' BLOCKED ')} ${decision.host} ${decision.method} ${decision.path}${hitSuffix}${reason}`;
      const key = JSON.stringify([
        event.provider ?? '',
        decision.action,
        decision.host,
        decision.method,
        decision.path,
        decision.reason ?? '',
        decision.hits,
      ]);
      return emitNetLine(key, clock, summary, `${gray('│ net')}      ${dim(clock)} ${summary}\n`);
    }

    if (!event.model) {
      const summary = `${badgeOf(event.provider)}${decision.host}${decision.path} ${dim(`(${decision.action})`)}${hitSuffix}`;
      const key = JSON.stringify([
        event.provider ?? '',
        decision.action,
        decision.host,
        decision.method,
        decision.path,
        decision.hits,
      ]);
      return emitNetLine(key, clock, summary, `${gray('│ net')}      ${dim(clock)} ${summary}\n`);
    }

    const req = event.request;
    setBounded(
      requestsById,
      event.id,
      {
        kind: req?.kind ?? 'user',
        ...(req?.label === undefined ? {} : { label: req.label }),
      },
      MAX_TRACKED_REQUESTS,
    );

    if (req?.kind === 'internal') {
      const tag = `${event.provider ?? 'model'}:${req.label ?? 'internal'}`;
      const bracket =
        hitText.length > 0 ? `${blue(`[${tag} · `)}${hitText}${blue(']')}` : blue(`[${tag}]`);
      const textLines = req.text !== undefined ? linesOf(cap(req.text)) : [];
      const [first, ...restLines] = textLines;
      let out = `${blue('│ internal')} ${dim(clock)} ${bracket}${first !== undefined ? ` ${dim(hi(first, dimResume))}` : ''}\n`;
      for (const line of restLines) {
        out += `${blue('│')} ${dim(hi(line, dimResume))}\n`;
      }
      return emitText(out + formatHooks(req.hooks));
    }

    if (req?.kind === 'tool_result') {
      return emitText(formatHooks(req.hooks) + formatToolResults(req.toolResults, decision.hits));
    }

    turn += 1;
    const providerLabel = event.provider ?? 'model';
    const lead = hasOutput ? '\n' : '';
    const actionLabel = decision.action === 'tokenized' ? 'scrubbed' : 'forwarded';
    let out = `${lead}${turnDivider(turn, providerLabel, clock)}\n`;
    out += `${green('┃')} ${greenBg(' YOU ')} ${dim(`${clock} · outbound (${actionLabel})`)}${hitSuffix}\n`;
    if (req?.text !== undefined && req.text.length > 0) {
      for (const line of linesOf(cap(req.text))) {
        out += `${green('┃')} ${whiteBold(hi(line, whiteResume))}\n`;
      }
    }
    out += formatHooks(req?.hooks);
    out += formatToolResults(req?.toolResults, decision.hits);
    return emitText(out);
  };

  const renderInbound = (
    state: InFlightReply,
    meta: RequestMeta | undefined,
    endTime: string,
  ): string => {
    const clock = clockOf(endTime);
    const thinkingTag = state.thinking ? ' · [thinking]' : '';

    if (meta?.kind === 'internal') {
      const pieces = state.blocks.map((block) =>
        block.kind === 'text' ? block.text : `tool: ${block.name} ${block.args}`,
      );
      const text = pieces.join('\n').trim();
      if (text.length === 0) return '';
      const [first = '', ...restLines] = linesOf(cap(text));
      let out = `${blue('│')} ${blue('↳')} ${dim(hi(first, dimResume))}\n`;
      for (const line of restLines) {
        out += `${blue('│')}   ${dim(hi(line, dimResume))}\n`;
      }
      return emitText(out);
    }

    if (state.hasTools) {
      let out = '';
      let showedThinking = false;
      for (const block of state.blocks) {
        if (block.kind === 'text') {
          const trimmed = block.text.trim();
          if (trimmed.length === 0) continue;
          const think = !showedThinking ? thinkingTag : '';
          showedThinking = true;
          out += `${cyan('│')} ${dim(`${state.provider} (calling tool) ${clock}${think}`)}\n`;
          for (const line of linesOf(cap(trimmed))) {
            out += `${cyan('│')} ${dim(hi(line, dimResume))}\n`;
          }
        } else {
          const args =
            block.args.length > 0 ? ` ${magenta(hi(cap(block.args), magentaResume))}` : '';
          out += `${magenta('│')} ${magenta(`tool: ${block.name}`)}${args}\n`;
        }
      }
      return emitText(out);
    }

    const text = state.blocks
      .filter((block): block is Extract<ReplyBlock, { kind: 'text' }> => block.kind === 'text')
      .map((block) => block.text)
      .join('')
      .trim();
    if (text.length === 0 && !state.thinking) return '';
    let out = `${cyan('┃')} ${cyanBg(` ${state.provider.toUpperCase()} `)} ${dim(`${clock} · pre-restore${thinkingTag}`)}\n`;
    if (text.length > 0) {
      for (const line of linesOf(cap(text))) {
        out += `${cyan('┃')} ${hi(line)}\n`;
      }
    }
    return emitText(out);
  };

  const formatter = (event: WatchEvent): string => {
    if (!matches(event)) return '';
    if (event.type === 'out') return renderOutbound(event);
    if (event.type === 'in-start') {
      setBounded(
        inFlight,
        event.id,
        {
          time: event.time,
          provider: event.provider,
          thinking: false,
          hasTools: false,
          blocks: [],
        },
        MAX_TRACKED_REQUESTS,
      );
      return '';
    }
    if (event.type === 'in-delta') {
      const state = inFlight.get(event.id);
      if (state === undefined) return '';
      const { delta } = event;
      if (delta.kind === 'thinking') {
        state.thinking = true;
      } else if (delta.kind === 'text') {
        const prev = state.blocks.at(-1);
        if (prev?.kind === 'text') prev.text += delta.text;
        else state.blocks.push({ kind: 'text', text: delta.text });
      } else if (delta.kind === 'tool_start') {
        state.hasTools = true;
        state.blocks.push({ kind: 'tool', name: delta.name, args: '' });
      } else {
        const prev = state.blocks.at(-1);
        if (prev?.kind === 'tool') prev.args += delta.text;
        else {
          state.hasTools = true;
          state.blocks.push({ kind: 'tool', name: 'tool', args: delta.text });
        }
      }
      return '';
    }
    const state = inFlight.get(event.id);
    inFlight.delete(event.id);
    const meta = requestsById.get(event.id);
    requestsById.delete(event.id);
    if (state === undefined) return '';
    return renderInbound(state, meta, event.time);
  };
  return Object.assign(formatter, { flush: flushPendingNet });
}

export interface WatchClientOptions extends WatchFilter {
  readonly write: (text: string) => void;
  readonly onSignals: (signals: readonly NodeJS.Signals[], stop: () => void) => void;
  readonly sinceMs?: number;
  readonly last?: number;
  readonly follow?: boolean;
}

export type WatchClientOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly kind: 'not-running' }
  | { readonly ok: false; readonly kind: 'error'; readonly message: string };

type HandshakeResult =
  | { readonly ok: true; readonly port: number; readonly pid: number }
  | { readonly ok: false; readonly message: string };

function parseHandshake(line: string): HandshakeResult {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { ok: false, message: 'the running proxy gave no answer' };
  }
  if (!isRecord(value)) return { ok: false, message: 'the running proxy gave no answer' };
  if (
    value.ok === true &&
    value.watching === true &&
    typeof value.port === 'number' &&
    typeof value.pid === 'number'
  ) {
    return { ok: true, port: value.port, pid: value.pid };
  }
  if (value.running === false) {
    return { ok: false, message: 'proxy is still starting; try again in a moment' };
  }
  if (value.ok === false && typeof value.error === 'string') {
    const message =
      value.error === 'not a control request'
        ? 'running proxy does not support watch: run amygdala stop && amygdala start'
        : value.error;
    return { ok: false, message };
  }
  return { ok: false, message: 'the running proxy gave no answer' };
}

function bannerText(port: number, pid: number, options: WatchFilter): string {
  const color = options.color !== false;
  const bold = (text: string) => (color ? `\x1b[1m${text}\x1b[0m` : text);
  const dim = (text: string) => (color ? `\x1b[2m${text}\x1b[0m` : text);
  const tags = [
    ...(options.provider === undefined ? [] : [`provider=${options.provider}`]),
    ...(options.modelOnly === true ? ['model-only'] : []),
  ];
  const scope = tags.length === 0 ? '' : ` [${tags.join(', ')}]`;
  return `${bold('amygdala watch')}${dim(`  port ${String(port)} (pid ${String(pid)})${scope}  placeholders in yellow; Ctrl-C stops`)}\n`;
}

/** Subscribes to `control.sock` for `dir` and writes formatted live wire events until Ctrl-C or proxy stop. */
export function watchStream(dir: string, options: WatchClientOptions): Promise<WatchClientOutcome> {
  const socketPath = join(dir, CONTROL_SOCKET);
  const format = createWatchFormatter(options);
  const dim = (text: string) => (options.color !== false ? `\x1b[2m${text}\x1b[0m` : text);

  return new Promise((resolve) => {
    const client = net.connect(socketPath);
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    let settled = false;
    let watching = false;

    const finish = (outcome: WatchClientOutcome) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };

    const handleLine = (line: string) => {
      if (line.length === 0) return;
      if (!watching) {
        const handshake = parseHandshake(line);
        if (!handshake.ok) {
          client.destroy();
          finish({ ok: false, kind: 'error', message: handshake.message });
          return;
        }
        watching = true;
        options.write(bannerText(handshake.port, handshake.pid, options));
        return;
      }
      const event = parseWatchEvent(line);
      if (event === undefined) return;
      const rendered = format(event);
      if (rendered.length > 0) options.write(rendered);
    };

    const drainLines = () => {
      let idx = buffer.indexOf('\n');
      while (idx >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        handleLine(line);
        if (settled) return;
        idx = buffer.indexOf('\n');
      }
    };

    const onDisconnect = () => {
      if (settled) return;
      if (watching) {
        const tail = format.flush();
        if (tail.length > 0) options.write(tail);
        if (options.follow !== false) options.write(`\n${dim('proxy stopped')}\n`);
        finish({ ok: true });
      } else {
        finish({ ok: false, kind: 'error', message: 'the running proxy gave no answer' });
      }
    };

    options.onSignals(['SIGINT', 'SIGTERM'], () => {
      finish({ ok: true });
      client.destroy();
    });

    client.on('connect', () => {
      const payload = {
        op: 'watch',
        ...(options.sinceMs === undefined ? {} : { sinceMs: options.sinceMs }),
        ...(options.last === undefined ? {} : { last: options.last }),
        ...(options.follow === undefined ? {} : { follow: options.follow }),
      };
      client.write(`${JSON.stringify(payload)}\n`);
    });

    client.on('data', (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      drainLines();
    });

    client.on('end', () => {
      buffer += decoder.end();
      drainLines();
      if (!settled && buffer.length > 0) {
        handleLine(buffer);
        buffer = '';
      }
      onDisconnect();
    });

    client.on('close', onDisconnect);

    client.on('error', (error: NodeJS.ErrnoException) => {
      if (settled) return;
      if (!watching && (error.code === 'ENOENT' || error.code === 'ECONNREFUSED')) {
        finish({ ok: false, kind: 'not-running' });
        return;
      }
      finish({ ok: false, kind: 'error', message: error.message });
    });
  });
}
