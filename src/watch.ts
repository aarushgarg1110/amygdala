import { isRecord } from './engine/stream.ts';
import { PLACEHOLDER_CANDIDATE } from './engine/tokenize.ts';
import type { WatchDelta } from './providers/types.ts';
import type { Decision } from './scrub.ts';

/** Drop a stalled watcher rather than backpressuring live proxy traffic (#157). */
export const MAX_WATCHER_BUFFER_BYTES = 1024 * 1024;
const SUMMARY_LIMIT = 600;
const DELTA_LIMIT = 10_000;

/** One NDJSON event pushed from `serve` to connected `amygdala watch` clients (placeholders only). */
export type WatchEvent =
  | {
      readonly type: 'out';
      readonly id: number;
      readonly time: string;
      readonly provider?: string;
      readonly model: boolean;
      readonly decision: Decision;
      readonly summary?: string;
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

/** Fan-out broadcaster on `control.sock`: zero cost when idle, drops stalled subscribers. */
export interface WatchHub {
  hasWatchers(): boolean;
  add(sink: WatchSink): void;
  emit(event: WatchEvent): void;
  closeAll(): void;
}

export function createWatchHub(maxBufferBytes = MAX_WATCHER_BUFFER_BYTES): WatchHub {
  const sinks = new Set<WatchSink>();
  const drop = (sink: WatchSink) => {
    sinks.delete(sink);
    sink.destroy();
  };
  return {
    hasWatchers: () => sinks.size > 0,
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
      if (sinks.size === 0) return;
      const line = `${JSON.stringify(event)}\n`;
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
    closeAll: () => {
      for (const sink of [...sinks]) drop(sink);
    },
  };
}

export interface WatchFilter {
  readonly provider?: string;
  readonly modelOnly?: boolean;
  readonly color?: boolean;
}

const isDecision = (value: unknown): value is Decision =>
  isRecord(value) &&
  typeof value.host === 'string' &&
  typeof value.method === 'string' &&
  typeof value.path === 'string' &&
  (value.action === 'forwarded' || value.action === 'tokenized' || value.action === 'blocked') &&
  isRecord(value.hits);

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
      ...(typeof value.summary === 'string' ? { summary: value.summary } : {}),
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

/** Stateful terminal renderer matching e3-live/live.mts across all registered providers (#157). */
export function createWatchFormatter(options: WatchFilter = {}): (event: WatchEvent) => string {
  const color = options.color !== false;
  const paint = (code: string) => (text: string) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  const dim = paint('2');
  const yellow = paint('33;1');
  const cyan = paint('36');
  const magenta = paint('35');
  const green = paint('32');
  const red = paint('41;97;1');
  const bold = paint('1');

  const showText = (text: string, limit = SUMMARY_LIMIT, resume = '') =>
    (text.length > limit ? `${text.slice(0, limit)}${dim(' …')}` : text).replace(
      PLACEHOLDER_CANDIDATE,
      (match) => `${yellow(match)}${resume}`,
    );

  const showProvider = options.provider === undefined;
  let inLineOpen = false;
  let inThinking = false;

  const closeLine = () => {
    if (!inLineOpen) return '';
    inLineOpen = false;
    inThinking = false;
    return '\n';
  };

  const badgeOf = (provider: string | undefined) =>
    showProvider && provider !== undefined ? `${dim(`[${provider}]`)} ` : '';

  const matches = (event: WatchEvent): boolean => {
    if (options.provider !== undefined && event.provider !== options.provider) return false;
    if (options.modelOnly === true && event.type === 'out' && !event.model) return false;
    return true;
  };

  return (event) => {
    if (!matches(event)) return '';
    if (event.type === 'out') {
      const { decision } = event;
      const action =
        decision.action === 'tokenized'
          ? green('tokenized')
          : decision.action === 'blocked'
            ? red(' blocked ')
            : decision.action;
      const hits = Object.entries(decision.hits)
        .map(([name, count]) => ` ${yellow(`${name}=${String(count)}`)}`)
        .join('');
      const reason = decision.reason === undefined ? '' : ` ${dim(`(${decision.reason})`)}`;
      const head = `${closeLine()}${dim(clockOf(event.time))} ${bold('→ out')}  ${badgeOf(event.provider)}${action} ${decision.host} ${decision.method} ${decision.path}${hits}${reason}\n`;
      if (event.summary === undefined || event.summary.length === 0) return head;
      return `${head}          ${dim('newest:')} ${showText(event.summary)}\n`;
    }
    if (event.type === 'in-start') {
      const prefix = closeLine();
      inLineOpen = true;
      inThinking = false;
      return `${prefix}${dim(clockOf(event.time))} ${cyan('← in ')}  ${badgeOf(event.provider)}`;
    }
    if (event.type === 'in-delta') {
      const { delta } = event;
      if (delta.kind === 'thinking') {
        if (inThinking) return '';
        inThinking = true;
        return `${dim('[thinking]')} `;
      }
      inThinking = false;
      if (delta.kind === 'tool_start') {
        return `\n          ${magenta(`tool_use ${delta.name}`)} `;
      }
      if (delta.kind === 'tool_args') {
        const resume = color ? '\x1b[35m' : '';
        return magenta(showText(delta.text, DELTA_LIMIT, resume));
      }
      return showText(delta.text, DELTA_LIMIT);
    }
    return closeLine();
  };
}
