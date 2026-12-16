import { StringDecoder } from 'node:string_decoder';
import { restoreMessage } from '../engine/restore.ts';
import { isRecord, StreamParser, type StreamEvent } from '../engine/stream.ts';
import type { MediaHandler } from '../media.ts';
import { restoringChunks } from '../reply.ts';
import { extractTags } from './tags.ts';
import type { ChunkObserver, MediaKind, Provider, WatchDelta, WatchRequest } from './types.ts';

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
  'platform.claude.com',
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

function claudeBlockMedia(block: Readonly<Record<string, unknown>>):
  | {
      readonly kind: MediaKind;
      readonly mime: string | undefined;
      readonly data: string;
      readonly wrapped: boolean;
    }
  | undefined {
  const wrapped = isRecord(block.source);
  const source = wrapped ? (block.source as Readonly<Record<string, unknown>>) : block;
  const kind = claudeMediaKind(source);
  if (kind === undefined || typeof source.data !== 'string') return undefined;
  const mime =
    typeof source.media_type === 'string' && source.media_type.length > 0
      ? source.media_type
      : undefined;
  return { kind, mime, data: source.data, wrapped };
}

async function rewriteClaudeBlocks(
  blocks: readonly unknown[],
  handle: MediaHandler,
  inTool: boolean,
): Promise<readonly unknown[]> {
  let changed = false;
  const next: unknown[] = [];
  for (const block of blocks) {
    if (!isRecord(block)) {
      next.push(block);
      continue;
    }
    if (block.type === 'tool_result' && Array.isArray(block.content)) {
      const content = await rewriteClaudeBlocks(block.content, handle, true);
      if (content !== block.content) {
        changed = true;
        next.push({ ...block, content });
      } else {
        next.push(block);
      }
      continue;
    }
    const media = claudeBlockMedia(block);
    if (media === undefined) {
      next.push(block);
      continue;
    }
    const outcome = await handle({
      kind: media.kind,
      mime: media.mime,
      data: media.data,
      fromTool: inTool,
    });
    if (outcome.kind === 'keep') {
      next.push(block);
    } else if (outcome.kind === 'strip') {
      changed = true;
      next.push({ type: 'text', text: outcome.notice });
    } else if (outcome.kind === 'extract') {
      changed = true;
      next.push({ type: 'text', text: outcome.text });
    } else {
      changed = true;
      next.push(
        media.wrapped
          ? {
              ...block,
              source: {
                ...(block.source as Readonly<Record<string, unknown>>),
                media_type: outcome.mimeType,
                data: outcome.data,
              },
            }
          : { ...block, media_type: outcome.mimeType, data: outcome.data },
      );
    }
  }
  return changed ? next : blocks;
}

async function rewriteClaudeMedia(body: unknown, handle: MediaHandler): Promise<unknown> {
  if (!isRecord(body) || !Array.isArray(body.messages)) return body;
  const original: unknown[] = body.messages;
  let changed = false;
  const messages: unknown[] = [];
  for (const message of original) {
    if (!isRecord(message) || !Array.isArray(message.content)) {
      messages.push(message);
      continue;
    }
    const content = await rewriteClaudeBlocks(message.content, handle, false);
    if (content !== message.content) {
      changed = true;
      messages.push({ ...message, content });
    } else {
      messages.push(message);
    }
  }
  return changed ? { ...body, messages } : body;
}

const CLAUDE_HOOK_TAGS = ['system-reminder', 'total_tokens'] as const;
const MAX_INTERNAL_SYSTEM_CHARS = 1500;

function claudeSystemText(system: unknown): string {
  if (typeof system === 'string') return system;
  if (!Array.isArray(system)) return '';
  return system
    .map((block) => (isRecord(block) && typeof block.text === 'string' ? block.text : ''))
    .filter((text) => text.length > 0)
    .join('\n');
}

function claudeToolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every((item) => isRecord(item) && item.type === 'text' && typeof item.text === 'string')
  ) {
    return content.map((item) => (item as { text: string }).text).join('\n');
  }
  return JSON.stringify(content);
}

function classifyClaudeInternal(
  text: string,
  systemText: string,
  hasTools: boolean,
): string | undefined {
  if (text.includes('[SUGGESTION MODE:')) return 'suggest';
  if (text.startsWith('The user stepped away and is coming back.')) return 'recap';
  if (hasTools) return undefined;
  if (
    text.includes('<session>') ||
    (systemText.length < MAX_INTERNAL_SYSTEM_CHARS &&
      /\btitle\b/i.test(systemText) &&
      /\b(?:session|conversation)\b/i.test(systemText))
  ) {
    return 'title';
  }
  if (
    systemText.length < MAX_INTERNAL_SYSTEM_CHARS &&
    (systemText.includes('isNewTopic') || systemText.includes('new conversation topic'))
  ) {
    return 'topic';
  }
  return undefined;
}

function contentBlocksOf(content: unknown): readonly unknown[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (Array.isArray(content)) {
    const items: unknown[] = content;
    return items;
  }
  return [];
}

/** Collects every message after the last assistant turn (Claude Code appends trailing `role: "system"` messages). */
function trailingTurnMessages(messages: readonly unknown[]): readonly Record<string, unknown>[] {
  const trailing: Record<string, unknown>[] = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!isRecord(msg)) break;
    if (trailing.length > 0 && msg.role === 'assistant') break;
    trailing.push(msg);
    if (msg.role === 'assistant') break;
  }
  trailing.reverse();
  return trailing;
}

function inspectClaudeRequest(body: unknown): WatchRequest | undefined {
  if (!isRecord(body) || !Array.isArray(body.messages) || body.messages.length === 0) {
    return undefined;
  }
  const trailing = trailingTurnMessages(body.messages);
  if (trailing.length === 0) return undefined;

  const texts: string[] = [];
  const hooks: string[] = [];
  const toolResults: string[] = [];
  for (const msg of trailing) {
    const blocks = contentBlocksOf(msg.content);
    const isSystemMsg = msg.role === 'system';
    for (const block of blocks) {
      if (!isRecord(block)) {
        texts.push(String(block));
      } else if (block.type === 'text' && typeof block.text === 'string') {
        const { extracted, rest } = extractTags(block.text, CLAUDE_HOOK_TAGS);
        hooks.push(...extracted);
        if (rest.length > 0) {
          if (isSystemMsg) hooks.push(rest);
          else texts.push(rest);
        }
      } else if (block.type === 'tool_result') {
        toolResults.push(claudeToolResultText(block.content));
      } else if (block.type === 'tool_use' && typeof block.name === 'string') {
        texts.push(`tool_use ${block.name}`);
      } else {
        texts.push(`[${typeof block.type === 'string' ? block.type : 'block'}]`);
      }
    }
  }

  const joined = texts.join('\n');
  const hookFields = hooks.length > 0 ? { hooks } : {};
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
  const internal = classifyClaudeInternal(joined, claudeSystemText(body.system), hasTools);
  if (internal !== undefined) {
    return {
      kind: 'internal',
      label: internal,
      ...(joined.length > 0 ? { text: joined } : {}),
      ...hookFields,
    };
  }
  if (toolResults.length > 0 && texts.length === 0) {
    return { kind: 'tool_result', toolResults, ...hookFields };
  }
  if (texts.length === 0 && hooks.length === 0 && toolResults.length === 0) return undefined;
  return {
    kind: 'user',
    ...(joined.length > 0 ? { text: joined } : {}),
    ...hookFields,
    ...(toolResults.length > 0 ? { toolResults } : {}),
  };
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
  rewriteMedia: rewriteClaudeMedia,
  createStreamRestorer: (map, trust) => restoringChunks(map, trust),
  restoreWholeReply: (body, map, trust) => restoreMessage(body, map, trust),
  inspectRequest: inspectClaudeRequest,
  createStreamObserver: createClaudeStreamObserver,
  observeWholeReply: observeClaudeWholeReply,
};
