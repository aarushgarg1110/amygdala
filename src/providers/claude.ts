import { StringDecoder } from 'node:string_decoder';
import { restoreMessage } from '../engine/restore.ts';
import { isRecord, StreamParser, type StreamEvent } from '../engine/stream.ts';
import { restoringChunks } from '../reply.ts';
import type { ChunkObserver, MediaKind, Provider, WatchDelta } from './types.ts';

/** Domains Anthropic owns: a host belongs to Anthropic when it matches or sits under one (#152). */
export const CLAUDE_VENDOR_DOMAINS: readonly string[] = [
  'anthropic.com',
  'claude.ai',
  'claude.com',
];

/** The Claude Code hosts decrypted and scanned by default. */
export const CLAUDE_INTERCEPT_HOSTS: readonly string[] = [
  'api.anthropic.com',
  'mcp-proxy.anthropic.com',
  'claude.ai',
  'code.claude.com',
  // Claude Code's own downloads; tunnelled unscanned until 12-10 (#150).
  'downloads.claude.ai',
  'http-intake.logs.us5.datadoghq.com',
];

const API_HOST = 'api.anthropic.com';
const MODEL_PATH = /^\/v1\/messages(?:\/|$)/;
// Signed by the API: changing one is rejected with a 400, and Claude wrote them from placeholders.
const SIGNED_BLOCKS = new Set(['thinking', 'redacted_thinking']);

const isBase64Block = (record: Readonly<Record<string, unknown>>): boolean =>
  record.type === 'base64' && typeof record.data === 'string';

function claudeMediaKind(record: Readonly<Record<string, unknown>>): MediaKind | undefined {
  if (!isBase64Block(record)) return undefined;
  const mediaType = typeof record.media_type === 'string' ? record.media_type : '';
  return mediaType.startsWith('image/') ? 'image' : 'document';
}

function summarizeClaudeBlock(block: unknown): string {
  if (!isRecord(block)) return String(block);
  if (block.type === 'text' && typeof block.text === 'string') return block.text;
  if (block.type === 'tool_result') {
    const content =
      typeof block.content === 'string' ? block.content : JSON.stringify(block.content);
    return `tool_result: ${content}`;
  }
  if (block.type === 'tool_use' && typeof block.name === 'string') return `tool_use ${block.name}`;
  return `[${typeof block.type === 'string' ? block.type : 'block'}]`;
}

function summarizeClaudeRequest(body: unknown): string | undefined {
  if (!isRecord(body) || !Array.isArray(body.messages) || body.messages.length === 0) {
    return undefined;
  }
  const last: unknown = body.messages.at(-1);
  if (!isRecord(last)) return undefined;
  if (typeof last.content === 'string') return last.content;
  if (!Array.isArray(last.content)) return undefined;
  const parts = last.content.map(summarizeClaudeBlock);
  return parts.length === 0 ? undefined : parts.join('\n    ');
}

function emitClaudeEvent(event: StreamEvent, emit: (delta: WatchDelta) => void): void {
  if (!isRecord(event.data)) return;
  const { type, content_block: block, delta } = event.data;
  if (type === 'content_block_start' && isRecord(block)) {
    if (block.type === 'tool_use' && typeof block.name === 'string') {
      emit({ kind: 'tool_start', name: block.name });
    } else if (block.type === 'thinking') {
      emit({ kind: 'thinking' });
    }
    return;
  }
  if (!isRecord(delta)) return;
  if (delta.type === 'text_delta' && typeof delta.text === 'string') {
    emit({ kind: 'text', text: delta.text });
  } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
    emit({ kind: 'tool_args', text: delta.partial_json });
  } else if (delta.type === 'thinking_delta') {
    emit({ kind: 'thinking' });
  }
}

function createClaudeStreamObserver(emit: (delta: WatchDelta) => void): ChunkObserver {
  const decoder = new StringDecoder('utf8');
  const parser = new StreamParser();
  const forward = (events: StreamEvent[]) => {
    for (const event of events) emitClaudeEvent(event, emit);
  };
  return {
    push: (chunk) => {
      forward(parser.push(decoder.write(chunk)));
    },
    end: () => {
      forward([...parser.push(decoder.end()), ...parser.end()]);
    },
  };
}

function observeClaudeWholeReply(body: string, emit: (delta: WatchDelta) => void): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.content)) return;
  for (const block of parsed.content) {
    if (!isRecord(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      emit({ kind: 'text', text: block.text });
    } else if (block.type === 'thinking') {
      emit({ kind: 'thinking' });
    } else if (block.type === 'tool_use' && typeof block.name === 'string') {
      emit({ kind: 'tool_start', name: block.name });
      if (block.input !== undefined) emit({ kind: 'tool_args', text: JSON.stringify(block.input) });
    }
  }
}

export const claudeProvider: Provider = {
  id: 'claude',
  displayName: 'Claude Code',
  vendorName: 'Anthropic',
  defaultInterceptHosts: CLAUDE_INTERCEPT_HOSTS,
  isVendorHost: (host) => {
    const name = host.toLowerCase();
    return CLAUDE_VENDOR_DOMAINS.some((domain) => name === domain || name.endsWith(`.${domain}`));
  },
  isModelRequest: (host, method, path) =>
    host === API_HOST && method === 'POST' && MODEL_PATH.test(path),
  isSignedBlock: (record) => typeof record.type === 'string' && SIGNED_BLOCKS.has(record.type),
  isUntouchedKey: (record, key) => key === 'signature' || (isBase64Block(record) && key === 'data'),
  mediaKind: claudeMediaKind,
  createStreamRestorer: (map, trust) => restoringChunks(map, trust),
  restoreWholeReply: (body, map, trust) => restoreMessage(body, map, trust),
  summarizeRequest: summarizeClaudeRequest,
  createStreamObserver: createClaudeStreamObserver,
  observeWholeReply: observeClaudeWholeReply,
};
