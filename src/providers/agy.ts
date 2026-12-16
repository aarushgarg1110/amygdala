import { StringDecoder } from 'node:string_decoder';
import { holdFrom, restoreValue } from '../engine/restore.ts';
import { isRecord, StreamParser } from '../engine/stream.ts';
import type { TokenMap } from '../engine/token-map.ts';
import { restoreText } from '../engine/tokenize.ts';
import type { TrustOptions } from '../engine/trust.ts';
import type { MediaHandler } from '../media.ts';
import type { ChunkRestorer } from '../reply.ts';
import { extractTags } from './tags.ts';
import type { ChunkObserver, MediaKind, Provider, WatchDelta, WatchRequest } from './types.ts';

/** Antigravity CLI (`agy`) hosts decrypted and scanned by default (#158). */
export const AGY_INTERCEPT_HOSTS: readonly string[] = [
  'daily-cloudcode-pa.googleapis.com',
  'cloudcode-pa.googleapis.com',
  'aicode.googleapis.com',
  'play.googleapis.com',
  'safebrowsing.googleapis.com',
  'antigravity-cli-auto-updater-974169037036.us-central1.run.app',
];

/** Built-in `agy` tools that run locally, so their arguments receive real values back. */
export const AGY_TRUSTED_TOOLS: readonly string[] = [
  'read_file',
  'write_file',
  'edit_file',
  'run_command',
  'manage_task',
  'update_steps',
  'ask_question',
  'schedule',
  'define_subagent',
  'invoke_subagent',
  'manage_subagents',
  'send_message',
  'run_workflow',
  'swarm',
];

const MODEL_HOSTS = new Set(['daily-cloudcode-pa.googleapis.com', 'cloudcode-pa.googleapis.com']);
const MODEL_PATH = /^\/v1internal:(?:streamG|g)enerateContent$/;
const SKIP_NOTE_TYPES = new Set(['checkpoint', 'web_search']);

// Narrow to Google AI/CLI/telemetry hosts so OAuth/static hosts (www/storage.googleapis.com) tunnel cleanly.
const VENDOR_HOST_PATTERNS: readonly RegExp[] = [
  /^(?:[a-z0-9-]+\.)?(?:[a-z0-9-]+-)?cloudcode-pa(?:\.sandbox)?\.googleapis\.com$/,
  /^(?:[a-z0-9-]+\.)?aicode\.googleapis\.com$/,
  /^(?:[a-z0-9-]+\.)?generativelanguage\.googleapis\.com$/,
  /^(?:[a-z0-9-]+[.-])?aiplatform\.googleapis\.com$/,
  /^play\.googleapis\.com$/,
  /^safebrowsing\.googleapis\.com$/,
  /^antigravity-cli-auto-updater-[a-z0-9-]+(?:\.[a-z0-9-]+)?\.run\.app$/,
];

function inlineMime(record: Readonly<Record<string, unknown>>): string | undefined {
  if (typeof record.data !== 'string') return undefined;
  if (typeof record.mimeType === 'string') return record.mimeType;
  if (typeof record.mime_type === 'string') return record.mime_type;
  return undefined;
}

function agyMediaKind(record: Readonly<Record<string, unknown>>): MediaKind | undefined {
  const mime = inlineMime(record);
  if (mime === undefined) return undefined;
  return mime.startsWith('image/') ? 'image' : 'document';
}

interface InlineMatch {
  readonly record: Readonly<Record<string, unknown>>;
  readonly field: 'inlineData' | 'inline_data' | 'self';
  readonly mime: string;
  readonly data: string;
}

function inlineMatchOf(part: Readonly<Record<string, unknown>>): InlineMatch | undefined {
  const candidates: readonly (readonly ['inlineData' | 'inline_data' | 'self', unknown])[] = [
    ['inlineData', part.inlineData],
    ['inline_data', part.inline_data],
    ['self', part],
  ];
  for (const [field, value] of candidates) {
    if (!isRecord(value)) continue;
    const mime = inlineMime(value);
    if (mime !== undefined && typeof value.data === 'string') {
      return { record: value, field, mime, data: value.data };
    }
  }
  return undefined;
}

function replaceInlineData(
  part: Readonly<Record<string, unknown>>,
  match: InlineMatch,
  data: string,
  mimeType: string,
): Record<string, unknown> {
  const mimeKey = typeof match.record.mime_type === 'string' ? 'mime_type' : 'mimeType';
  const updatedInline = { ...match.record, [mimeKey]: mimeType, data };
  if (match.field === 'self') return updatedInline;
  return { ...part, [match.field]: updatedInline };
}

function displayNameOf(record: Readonly<Record<string, unknown>>): string | undefined {
  if (typeof record.displayName === 'string' && record.displayName.length > 0) {
    return record.displayName;
  }
  if (typeof record.display_name === 'string' && record.display_name.length > 0) {
    return record.display_name;
  }
  return undefined;
}

function replaceStrippedRefs(
  value: unknown,
  refs: ReadonlyMap<string, string>,
  used: Set<string>,
): unknown {
  if (refs.size === 0) return value;
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    const next = items.map((item) => replaceStrippedRefs(item, refs, used));
    return next.every((item, idx) => item === items[idx]) ? value : next;
  }
  if (!isRecord(value)) return value;
  if (typeof value.$ref === 'string') {
    const notice = refs.get(value.$ref);
    if (notice !== undefined) {
      used.add(value.$ref);
      return notice;
    }
  }
  const original = Object.entries(value);
  const entries = original.map(([key, item]): [string, unknown] => [
    key,
    replaceStrippedRefs(item, refs, used),
  ]);
  return entries.every(([, item], idx) => item === original[idx]?.[1])
    ? value
    : Object.fromEntries(entries);
}

function appendNoticesToResponse(response: unknown, notices: readonly string[]): unknown {
  if (notices.length === 0) return response;
  const joined = notices.join('\n');
  if (typeof response === 'string') {
    return response.length > 0 ? `${response}\n${joined}` : joined;
  }
  if (isRecord(response)) {
    if (typeof response.output === 'string') {
      const output = response.output.length > 0 ? `${response.output}\n${joined}` : joined;
      return { ...response, output };
    }
    return { ...response, amygdala_note: joined };
  }
  return { output: joined };
}

async function rewriteFunctionResponse(
  fr: Readonly<Record<string, unknown>>,
  handle: MediaHandler,
): Promise<Readonly<Record<string, unknown>>> {
  if (!Array.isArray(fr.parts)) return fr;
  const kept: unknown[] = [];
  const textEntries: { readonly text: string; readonly displayName?: string }[] = [];
  const refs = new Map<string, string>();
  let partsChanged = false;
  for (const part of fr.parts) {
    const match = isRecord(part) ? inlineMatchOf(part) : undefined;
    const kind = match === undefined ? undefined : agyMediaKind(match.record);
    if (match === undefined || kind === undefined) {
      kept.push(part);
      continue;
    }
    const outcome = await handle({
      kind,
      mime: match.mime,
      data: match.data,
      fromTool: true,
    });
    if (outcome.kind === 'keep') {
      kept.push(part);
    } else if (outcome.kind === 'redact') {
      partsChanged = true;
      kept.push(
        replaceInlineData(
          part as Readonly<Record<string, unknown>>,
          match,
          outcome.data,
          outcome.mimeType,
        ),
      );
    } else {
      partsChanged = true;
      const text = outcome.kind === 'strip' ? outcome.notice : outcome.text;
      const displayName = displayNameOf(match.record);
      if (displayName !== undefined) refs.set(displayName, text);
      textEntries.push(displayName === undefined ? { text } : { text, displayName });
    }
  }
  if (!partsChanged) return fr;
  if (textEntries.length === 0) return { ...fr, parts: kept };
  const usedRefs = new Set<string>();
  const resolved = replaceStrippedRefs(fr.response, refs, usedRefs);
  const unreferenced = textEntries
    .filter((entry) => entry.displayName === undefined || !usedRefs.has(entry.displayName))
    .map((entry) => entry.text);
  const response = appendNoticesToResponse(resolved, unreferenced);
  // FunctionResponsePart only permits inlineData/fileData (no text), so drop replaced parts
  // and omit an empty parts array rather than risking a 400 INVALID_ARGUMENT.
  const rest = Object.fromEntries(Object.entries(fr).filter(([key]) => key !== 'parts'));
  return kept.length > 0 ? { ...rest, response, parts: kept } : { ...rest, response };
}

async function rewriteAgyMedia(body: unknown, handle: MediaHandler): Promise<unknown> {
  if (!isRecord(body)) return body;
  const req = isRecord(body.request) ? body.request : body;
  const wrapped = req !== body;
  if (!Array.isArray(req.contents)) return body;
  const originalContents: unknown[] = req.contents;
  let changed = false;
  const contents: unknown[] = [];
  for (const content of originalContents) {
    if (!isRecord(content) || !Array.isArray(content.parts)) {
      contents.push(content);
      continue;
    }
    const originalParts: unknown[] = content.parts;
    const turnHasTool = originalParts.some(
      (part) => isRecord(part) && isRecord(part.functionResponse),
    );
    let partsChanged = false;
    const parts: unknown[] = [];
    for (const part of originalParts) {
      if (!isRecord(part)) {
        parts.push(part);
        continue;
      }
      if (isRecord(part.functionResponse)) {
        const nextFr = await rewriteFunctionResponse(part.functionResponse, handle);
        if (nextFr !== part.functionResponse) {
          partsChanged = true;
          parts.push({ ...part, functionResponse: nextFr });
        } else {
          parts.push(part);
        }
        continue;
      }
      const match = inlineMatchOf(part);
      const kind = match === undefined ? undefined : agyMediaKind(match.record);
      if (match === undefined || kind === undefined) {
        parts.push(part);
        continue;
      }
      const outcome = await handle({
        kind,
        mime: match.mime,
        data: match.data,
        fromTool: turnHasTool,
      });
      if (outcome.kind === 'keep') {
        parts.push(part);
      } else if (outcome.kind === 'redact') {
        partsChanged = true;
        parts.push(replaceInlineData(part, match, outcome.data, outcome.mimeType));
      } else {
        partsChanged = true;
        parts.push({ text: outcome.kind === 'strip' ? outcome.notice : outcome.text });
      }
    }
    if (partsChanged) {
      changed = true;
      contents.push({ ...content, parts });
    } else {
      contents.push(content);
    }
  }
  if (!changed) return body;
  const nextReq = { ...req, contents };
  return wrapped ? { ...body, request: nextReq } : nextReq;
}

function injectAgyNote(body: unknown, note: string): unknown {
  if (!isRecord(body) || !isRecord(body.request)) return body;
  if (typeof body.requestType === 'string' && SKIP_NOTE_TYPES.has(body.requestType)) return body;
  const req = body.request;
  const si = req.systemInstruction;
  if (si === undefined) {
    return { ...body, request: { ...req, systemInstruction: { parts: [{ text: note }] } } };
  }
  if (!isRecord(si) || !Array.isArray(si.parts)) return body;
  const parts: unknown[] = si.parts;
  if (parts.some((part) => isRecord(part) && part.text === note)) return body;
  return {
    ...body,
    request: { ...req, systemInstruction: { ...si, parts: [...parts, { text: note }] } },
  };
}

interface AgyTrust {
  readonly tools: ReadonlySet<string>;
  readonly mcpServers: ReadonlySet<string>;
}

const agyTrust = (options: TrustOptions = {}): AgyTrust => ({
  tools: new Set(options.trustedTools ?? AGY_TRUSTED_TOOLS),
  mcpServers: new Set(options.trustedMcpServers ?? []),
});

function restoreFunctionCall(
  part: Readonly<Record<string, unknown>>,
  map: TokenMap,
  trust: AgyTrust,
): Record<string, unknown> {
  const fc = part.functionCall;
  if (!isRecord(fc) || typeof fc.name !== 'string' || !isRecord(fc.args)) return part;
  if (fc.name === 'call_mcp_tool') {
    const server = typeof fc.args.ServerName === 'string' ? fc.args.ServerName : undefined;
    if (server === undefined || !trust.mcpServers.has(server)) return part;
    const restored = restoreValue(fc.args.Arguments, map);
    return restored === fc.args.Arguments
      ? part
      : { ...part, functionCall: { ...fc, args: { ...fc.args, Arguments: restored } } };
  }
  if (!trust.tools.has(fc.name)) return part;
  const restored = restoreValue(fc.args, map);
  return restored === fc.args ? part : { ...part, functionCall: { ...fc, args: restored } };
}

function mapCandidates(
  data: unknown,
  visit: (candidate: unknown, index: number) => unknown,
): unknown {
  if (!isRecord(data)) return data;
  const envelope = isRecord(data.response) ? data.response : data;
  const wrapped = envelope !== data;
  if (!Array.isArray(envelope.candidates)) return data;
  const original: unknown[] = envelope.candidates;
  const updated = original.map((candidate, idx) => visit(candidate, idx));
  if (updated.every((candidate, idx) => candidate === original[idx])) return data;
  const nextEnvelope = { ...envelope, candidates: updated };
  return wrapped ? { ...data, response: nextEnvelope } : nextEnvelope;
}

function restoreWholeCandidate(candidate: unknown, map: TokenMap, trust: AgyTrust): unknown {
  if (
    !isRecord(candidate) ||
    !isRecord(candidate.content) ||
    !Array.isArray(candidate.content.parts)
  ) {
    return candidate;
  }
  const original: unknown[] = candidate.content.parts;
  const parts = original.map((part) => {
    if (!isRecord(part)) return part;
    if (typeof part.text === 'string' && part.thought !== true) {
      const text = restoreText(part.text, map);
      return text === part.text ? part : { ...part, text };
    }
    return part.functionCall !== undefined ? restoreFunctionCall(part, map, trust) : part;
  });
  if (parts.every((part, idx) => part === original[idx])) return candidate;
  return { ...candidate, content: { ...candidate.content, parts } };
}

function restoreAgyReply(body: string, map: TokenMap, options?: TrustOptions): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return body;
  }
  const trust = agyTrust(options);
  const updated = mapCandidates(parsed, (candidate) =>
    restoreWholeCandidate(candidate, map, trust),
  );
  return updated === parsed ? body : JSON.stringify(updated);
}

function createAgyStreamRestorer(map: TokenMap, options?: TrustOptions): ChunkRestorer {
  const decoder = new StringDecoder('utf8');
  const parser = new StreamParser();
  const trust = agyTrust(options);
  const held = new Map<number, string>();

  const takeHeld = (slot: number): string => {
    const text = held.get(slot) ?? '';
    held.delete(slot);
    return text;
  };

  const restoreStreamCandidate = (candidate: unknown, idx: number): unknown => {
    if (!isRecord(candidate)) return candidate;
    const slot = typeof candidate.index === 'number' ? candidate.index : idx;
    const finished = candidate.finishReason !== undefined;
    const content = candidate.content;
    if (!isRecord(content) || !Array.isArray(content.parts)) {
      if (!finished || !held.has(slot)) return candidate;
      return { ...candidate, content: { role: 'model', parts: [{ text: takeHeld(slot) }] } };
    }
    let changed = false;
    const parts: unknown[] = [];
    for (const part of content.parts) {
      if (!isRecord(part)) {
        parts.push(part);
        continue;
      }
      if (typeof part.text === 'string' && part.thought !== true) {
        const combined = takeHeld(slot) + part.text;
        const from = finished ? combined.length : holdFrom(combined, map.prefixes);
        if (from < combined.length) held.set(slot, combined.slice(from));
        const sent = restoreText(combined.slice(0, from), map);
        if (sent !== part.text) {
          changed = true;
          parts.push({ ...part, text: sent });
        } else {
          parts.push(part);
        }
      } else if (part.functionCall !== undefined) {
        if (held.has(slot)) {
          parts.push({ text: takeHeld(slot) });
          changed = true;
        }
        const restored = restoreFunctionCall(part, map, trust);
        if (restored !== part) changed = true;
        parts.push(restored);
      } else {
        parts.push(part);
      }
    }
    if (finished && held.has(slot)) {
      parts.push({ text: takeHeld(slot) });
      changed = true;
    }
    return changed ? { ...candidate, content: { ...content, parts } } : candidate;
  };

  const restoreEvents = (events: ReturnType<StreamParser['push']>): string =>
    events
      .map((event) => {
        const updated = mapCandidates(event.data, restoreStreamCandidate);
        if (updated === event.data) return event.raw;
        const head = event.name === undefined ? '' : `event: ${event.name}\n`;
        return `${head}data: ${JSON.stringify(updated)}\n\n`;
      })
      .join('');

  return {
    push: (chunk) => restoreEvents(parser.push(decoder.write(chunk))),
    end: () => {
      const drained = restoreEvents([...parser.push(decoder.end()), ...parser.end()]);
      const flushed = [...held.entries()]
        .map(([index, text]) => {
          held.delete(index);
          const payload = {
            response: { candidates: [{ content: { role: 'model', parts: [{ text }] }, index }] },
          };
          return `data: ${JSON.stringify(payload)}\n\n`;
        })
        .join('');
      return drained + flushed;
    },
  };
}

const AGY_HOOK_TAGS = ['SYSTEM_MESSAGE', 'ADDITIONAL_METADATA', 'USER_SETTINGS_CHANGE'] as const;
const AGY_USER_TAGS = ['USER_REQUEST'] as const;
const AGY_SYSTEM_PREAMBLE =
  /The following is a <SYSTEM_MESSAGE> not actually sent by the user\.[^\n]*\n*/g;

/** Collects every trailing content item after the last `model` turn (agy appends PreInvocation hooks as a separate trailing `user` entry). */
function trailingAgyContents(contents: readonly unknown[]): readonly Record<string, unknown>[] {
  const trailing: Record<string, unknown>[] = [];
  for (let i = contents.length - 1; i >= 0; i -= 1) {
    const item = contents[i];
    if (!isRecord(item) || !Array.isArray(item.parts)) break;
    if (trailing.length > 0 && item.role === 'model') break;
    trailing.push(item);
    if (item.role === 'model') break;
  }
  trailing.reverse();
  return trailing;
}

function classifyAgyInternal(
  body: Readonly<Record<string, unknown>>,
  text: string,
): string | undefined {
  if (typeof body.requestType === 'string' && SKIP_NOTE_TYPES.has(body.requestType)) {
    return body.requestType;
  }
  if (text.startsWith('Classify the following command.')) return 'classify';
  return undefined;
}

function inspectAgyRequest(body: unknown): WatchRequest | undefined {
  if (!isRecord(body)) return undefined;
  const req = isRecord(body.request) ? body.request : body;
  if (!Array.isArray(req.contents) || req.contents.length === 0) return undefined;
  const trailing = trailingAgyContents(req.contents);
  if (trailing.length === 0) return undefined;

  const texts: string[] = [];
  const hooks: string[] = [];
  const toolResults: string[] = [];
  for (const content of trailing) {
    const parts = content.parts as readonly unknown[];
    for (const part of parts) {
      if (!isRecord(part) || part.thought === true) continue;
      if (typeof part.text === 'string') {
        const cleaned = part.text.replace(AGY_SYSTEM_PREAMBLE, '');
        const { extracted: hookParts, rest: afterHooks } = extractTags(cleaned, AGY_HOOK_TAGS);
        hooks.push(...hookParts);
        const { extracted: userParts, rest } = extractTags(afterHooks, AGY_USER_TAGS);
        texts.push(...userParts);
        if (rest.length > 0) texts.push(rest);
      } else if (
        isRecord(part.functionResponse) &&
        typeof part.functionResponse.name === 'string'
      ) {
        const res = part.functionResponse.response;
        const text = typeof res === 'string' ? res : JSON.stringify(res);
        toolResults.push(`${part.functionResponse.name}: ${text}`);
      } else if (isRecord(part.functionCall) && typeof part.functionCall.name === 'string') {
        texts.push(`tool_use ${part.functionCall.name}`);
      } else {
        const inline = isRecord(part.inlineData)
          ? agyMediaKind(part.inlineData)
          : agyMediaKind(part);
        texts.push(inline === undefined ? '[part]' : `[${inline}]`);
      }
    }
  }

  const joined = texts.join('\n');
  const hookFields = hooks.length > 0 ? { hooks } : {};
  const internal = classifyAgyInternal(body, joined);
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

function observeAgyPayload(data: unknown, emit: (delta: WatchDelta) => void): void {
  if (!isRecord(data)) return;
  const envelope = isRecord(data.response) ? data.response : data;
  if (!Array.isArray(envelope.candidates)) return;
  for (const candidate of envelope.candidates) {
    if (
      !isRecord(candidate) ||
      !isRecord(candidate.content) ||
      !Array.isArray(candidate.content.parts)
    ) {
      continue;
    }
    for (const part of candidate.content.parts) {
      if (!isRecord(part)) continue;
      if (part.thought === true) {
        emit({ kind: 'thinking' });
      } else if (typeof part.text === 'string' && part.text.length > 0) {
        emit({ kind: 'text', text: part.text });
      } else if (isRecord(part.functionCall) && typeof part.functionCall.name === 'string') {
        emit({ kind: 'tool_start', name: part.functionCall.name });
        if (part.functionCall.args !== undefined) {
          emit({ kind: 'tool_args', text: JSON.stringify(part.functionCall.args) });
        }
      }
    }
  }
}

function createAgyStreamObserver(emit: (delta: WatchDelta) => void): ChunkObserver {
  const decoder = new StringDecoder('utf8');
  const parser = new StreamParser();
  const forward = (events: ReturnType<StreamParser['push']>) => {
    for (const event of events) observeAgyPayload(event.data, emit);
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

function observeAgyWholeReply(body: string, emit: (delta: WatchDelta) => void): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return;
  }
  observeAgyPayload(parsed, emit);
}

export const agyProvider: Provider = {
  id: 'agy',
  displayName: 'Antigravity CLI',
  vendorName: 'Google',
  defaultInterceptHosts: AGY_INTERCEPT_HOSTS,
  isVendorHost: (host) => {
    const name = host.toLowerCase();
    return VENDOR_HOST_PATTERNS.some((pattern) => pattern.test(name));
  },
  isModelRequest: (host, method, path) =>
    MODEL_HOSTS.has(host.toLowerCase()) && method === 'POST' && MODEL_PATH.test(path),
  // Never skip a whole part carrying thoughtSignature: it can also hold functionCall or text.
  isSignedBlock: () => false,
  isUntouchedKey: (record, key) =>
    key === 'thoughtSignature' || (key === 'data' && inlineMime(record) !== undefined),
  mediaKind: agyMediaKind,
  injectNote: injectAgyNote,
  rewriteMedia: rewriteAgyMedia,
  createStreamRestorer: createAgyStreamRestorer,
  restoreWholeReply: restoreAgyReply,
  inspectRequest: inspectAgyRequest,
  createStreamObserver: createAgyStreamObserver,
  observeWholeReply: observeAgyWholeReply,
};
