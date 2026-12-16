import type http from 'node:http';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Detector } from './engine/detector.ts';
import { createOwnKeyDetector, OWN_KEY_DETECTOR } from './engine/detectors/own-key.ts';
import { KeyCollisionError, RequestTokenizer } from './engine/request.ts';
import { isRecord } from './engine/stream.ts';
import { PlaceholderCollisionError, TokenMap } from './engine/token-map.ts';
import { tokenizeText } from './engine/tokenize.ts';
import type { TrustOptions } from './engine/trust.ts';
import type { Forward, Relay, RequestHandler } from './intercept.ts';
import {
  createMediaProcessor,
  DEFAULT_MEDIA_POLICY,
  hasExtracted,
  hasRedacted,
  hasStripped,
  MediaCache,
  OwnKeyMediaError,
  resolveMediaPolicy,
  type ExtractedMedia,
  type MediaExplicit,
  type MediaHandler,
  type MediaPolicy,
  type RedactedMedia,
  type StrippedMedia,
} from './media.ts';
import { PROVIDERS, providerForModelRequest, providerForVendorHost } from './providers/registry.ts';
import type { Provider } from './providers/types.ts';
import { restoringRelay, type ReplyObserver } from './reply.ts';
import type { VisionOps } from './vision.ts';
import type { WatchEvent } from './watch.ts';

/** Minimal broadcaster surface used by createScrubber to emit live watch events (#157). */
export interface WatchEmitter {
  readonly hasWatchers: () => boolean;
  readonly emit: (event: WatchEvent) => void;
}

/** Anthropic refuses Messages requests over 32 MB, so nothing valid is ever larger. */
export const MAX_BODY_BYTES = 32 * 1024 * 1024;
// A model reply must arrive readable to be restored (the R1 and R5 recorders asked the same).
const READABLE = { 'accept-encoding': 'identity' };
// The decision's path when even the path couldn't be scanned: the raw one might hold a value.
const UNSCANNED = '(not scanned)';

/** What happened to one request, for the audit log (B4). It never holds a value. */
export interface Decision {
  readonly host: string;
  readonly method: string;
  /** The path without its query, protected values replaced by placeholders. */
  readonly path: string;
  readonly action: 'forwarded' | 'tokenized' | 'blocked';
  readonly reason: string | undefined;
  readonly hits: Readonly<Record<string, number>>;
  readonly images: number;
  readonly documents: number;
  /** Stripped media counts when at least one binary block was stripped by `[media]` policy. */
  readonly stripped?: StrippedMedia;
  /** Redacted image counts when local OCR painted over matched text boxes. */
  readonly redacted?: RedactedMedia;
  /** Extracted PDF counts when local PDFKit replaced a PDF with scrubbed text. */
  readonly extracted?: ExtractedMedia;
  /** The body has a `thread` field: the conversation is kept on Anthropic's side (Q10). */
  readonly thread: boolean;
}

export interface ScrubOptions {
  readonly key: Uint8Array;
  /** The config's detectors; amygdala's own key is always detected on top of them. */
  readonly detectors: readonly Detector[];
  readonly forward: Forward;
  readonly report: (decision: Decision) => void;
  /** Shared with the restorer, which needs the placeholders issued here. */
  readonly map?: TokenMap;
  /** Which tools get real values back in their arguments (the config's [restore] table). */
  readonly trust?: TrustOptions;
  readonly maxBodyBytes?: number;
  /** Registered providers used to match model requests and restore replies (#158). */
  readonly providers?: readonly Provider[];
  /** Session note appended to outbound model requests for providers with `injectNote` (#158). */
  readonly sessionNote?: string;
  /** How embedded binary media is handled on model requests (defaults to fail-closed strip). */
  readonly media?: MediaPolicy;
  /** Which `[media]` keys were configured explicitly, for Hybrid default resolution. */
  readonly mediaExplicit?: MediaExplicit;
  /** Local macOS Vision + PDFKit helper when available; omit to stay on pure Phase 1 strip. */
  readonly vision?: VisionOps;
  /** Optional live watch broadcaster; zero cost when `hasWatchers()` is false (#157). */
  readonly watch?: WatchEmitter;
  readonly now?: () => Date;
}

type Body =
  | { readonly ok: true; readonly bytes: Buffer }
  | { readonly ok: false; readonly reason: string; readonly gone: boolean };

type Hits = Record<string, number>;

interface Counted {
  readonly images: number;
  readonly documents: number;
  readonly stripped?: StrippedMedia;
  readonly redacted?: RedactedMedia;
  readonly extracted?: ExtractedMedia;
  readonly thread: boolean;
}

type Verdict =
  | (Counted & { readonly action: 'blocked'; readonly reason: string })
  | (Counted & {
      readonly action: 'forwarded' | 'tokenized';
      readonly reason: undefined;
      readonly send: Buffer;
      /** Post-tokenization parsed JSON body (never raw or blocked), reused for `watch` (#157). */
      readonly outBody?: unknown;
    });

const blocked = (reason: string, thread: boolean): Verdict => ({
  action: 'blocked',
  reason,
  images: 0,
  documents: 0,
  thread,
});

/** The whole body, unless it grows past `limit` (reading stops there) or the client leaves first. */
function readBody(request: http.IncomingMessage, limit: number, done: (body: Body) => void) {
  const chunks: Buffer[] = [];
  let size = 0;
  let settled = false;
  const settle = (body: Body) => {
    if (settled) return;
    settled = true;
    done(body);
  };
  request.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > limit) {
      request.pause();
      settle({ ok: false, reason: `the body is over ${String(limit)} bytes`, gone: false });
      return;
    }
    chunks.push(chunk);
  });
  request.on('end', () => {
    settle({ ok: true, bytes: Buffer.concat(chunks) });
  });
  request.on('close', () => {
    settle({ ok: false, reason: 'the client left before the body was complete', gone: true });
  });
}

// A malformed escape can't hide a value from the raw scan, so it just stays as it was.
function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function add(into: Hits, from: Readonly<Record<string, number>>) {
  for (const [name, count] of Object.entries(from)) into[name] = (into[name] ?? 0) + count;
}

const counts = (hits: Readonly<Record<string, number>>) =>
  Object.entries(hits)
    .map(([name, count]) => `${name}: ${String(count)}`)
    .join(', ');

function block(response: http.ServerResponse, reason: string, close: boolean) {
  const body = JSON.stringify({
    type: 'error',
    error: { type: 'invalid_request_error', message: `amygdala blocked this request: ${reason}` },
  });
  response.writeHead(400, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    // The unread rest of the body would be taken for the next request, so the connection ends.
    ...(close ? { connection: 'close' } : {}),
  });
  response.end(body);
}

interface Scanning {
  readonly request: http.IncomingMessage;
  readonly bytes: Buffer;
  readonly limit: number;
  readonly model: boolean;
  readonly url: string;
  readonly hits: Hits;
  readonly scan: (text: string, hits: Hits) => string;
  readonly tokenizer: RequestTokenizer;
  readonly detectors: readonly Detector[];
  readonly map: TokenMap;
  readonly rewriteMedia?: (body: unknown, handle: MediaHandler) => Promise<unknown>;
  readonly media: MediaPolicy;
  readonly vision?: VisionOps;
  readonly mediaCache: MediaCache;
  readonly injectNote?: (body: unknown, note: string) => unknown;
  readonly sessionNote?: string;
}

const isGzipEncoding = (encoding: string): boolean => {
  const normalized = encoding.trim().toLowerCase();
  return normalized === 'gzip' || normalized === 'x-gzip';
};

async function judge({
  request,
  bytes,
  limit,
  model,
  url,
  hits,
  scan,
  tokenizer,
  detectors,
  map,
  rewriteMedia,
  media,
  vision,
  mediaCache,
  injectNote,
  sessionNote,
}: Scanning): Promise<Verdict> {
  // The URL and headers can't be rewritten safely, so a value there blocks the request.
  const outside: Hits = {};
  scan(`${url}\n${decoded(url)}\n${request.rawHeaders.join('\n')}`, outside);
  add(hits, outside);
  if (Object.keys(outside).length > 0) {
    return blocked(`a protected value in the URL or headers (${counts(outside)})`, false);
  }
  const encoding = request.headers['content-encoding'];
  let gzipped = false;
  let plainBytes = bytes;
  if (encoding !== undefined) {
    if (!isGzipEncoding(encoding)) {
      return blocked('a compressed body cannot be scanned', false);
    }
    gzipped = true;
    if (bytes.length > 0) {
      try {
        plainBytes = gunzipSync(bytes, { maxOutputLength: limit });
      } catch {
        return blocked('a compressed body cannot be scanned', false);
      }
    }
  }
  if (plainBytes.length === 0) {
    return {
      action: 'forwarded',
      reason: undefined,
      send: bytes,
      images: 0,
      documents: 0,
      thread: false,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(plainBytes.toString('utf8'));
  } catch {
    return blocked('the body is not JSON', false);
  }
  const thread = isRecord(parsed) && parsed.thread !== undefined;
  const result = tokenizer.tokenize(parsed);
  add(hits, result.hits);
  if ((result.hits[OWN_KEY_DETECTOR] ?? 0) > 0) {
    return blocked("it holds amygdala's own key", thread);
  }
  const found = Object.keys(result.hits).length > 0;
  if (found && !model) {
    return blocked(`a protected value outside a model request (${counts(result.hits)})`, thread);
  }
  const { images, documents } = result;
  let bodyAfterMedia = result.body;
  let stripped: StrippedMedia | undefined;
  let redacted: RedactedMedia | undefined;
  let extracted: ExtractedMedia | undefined;
  if (model && rewriteMedia !== undefined) {
    const processor = createMediaProcessor({
      policy: media,
      detectors,
      map,
      ...(vision === undefined ? {} : { vision }),
      cache: mediaCache,
    });
    try {
      bodyAfterMedia = await rewriteMedia(result.body, processor.handle);
    } catch (error) {
      if (error instanceof OwnKeyMediaError) {
        return blocked("it holds amygdala's own key", thread);
      }
      throw error;
    }
    const summary = processor.summary();
    add(hits, summary.hits);
    if (hasStripped(summary.stripped)) stripped = summary.stripped;
    if (hasRedacted(summary.redacted)) redacted = summary.redacted;
    if (hasExtracted(summary.extracted)) extracted = summary.extracted;
  }
  const didMedia = stripped !== undefined || redacted !== undefined || extracted !== undefined;
  const outBody =
    model && sessionNote !== undefined && injectNote !== undefined
      ? injectNote(bodyAfterMedia, sessionNote)
      : bodyAfterMedia;
  const changed = found || didMedia || outBody !== bodyAfterMedia;
  const send = changed
    ? gzipped
      ? gzipSync(Buffer.from(JSON.stringify(outBody)))
      : Buffer.from(JSON.stringify(outBody))
    : bytes;
  return {
    action: found || didMedia ? 'tokenized' : 'forwarded',
    reason: undefined,
    send,
    outBody,
    images,
    documents,
    ...(stripped === undefined ? {} : { stripped }),
    ...(redacted === undefined ? {} : { redacted }),
    ...(extracted === undefined ? {} : { extracted }),
    thread,
  };
}

/**
 * The intercept handler's outbound half. Each request is read whole before anything is sent. A
 * model request goes up with its protected values replaced; any other request goes up unchanged
 * when it holds none and is blocked when it does; whatever can't be scanned is blocked (4.1, 4.3).
 */
export function createScrubber(options: ScrubOptions): RequestHandler {
  const map = options.map ?? new TokenMap(options.key);
  const detectors = [...options.detectors, createOwnKeyDetector(options.key)];
  const providers = options.providers ?? PROVIDERS;
  const fallbackTokenizer = new RequestTokenizer(detectors, map);
  const tokenizers = new Map<string, RequestTokenizer>(
    providers.map((provider) => [
      provider.id,
      new RequestTokenizer(detectors, map, undefined, provider),
    ]),
  );
  const relays = new Map<string, Relay>(
    providers.map((provider) => [provider.id, restoringRelay(map, options.trust, provider)]),
  );
  const limit = options.maxBodyBytes ?? MAX_BODY_BYTES;
  const media = resolveMediaPolicy(
    options.media ?? DEFAULT_MEDIA_POLICY,
    options.mediaExplicit ?? {},
    options.vision !== undefined,
  );
  const mediaCache = new MediaCache();
  const now = options.now ?? (() => new Date());
  let nextId = 0;
  const scan = (text: string, hits: Hits) => {
    const result = tokenizeText(text, detectors, map);
    add(hits, result.hits);
    return result.text;
  };

  return (request, response, target) => {
    // Node's server sets both on every request it parses.
    const url = String(request.url);
    const rawPath = url.replace(/\?.*$/s, '');
    const provider = providerForModelRequest(
      target.host,
      String(request.method),
      rawPath,
      providers,
    );
    const vendor = provider ?? providerForVendorHost(target.host, providers);
    const model = provider !== undefined;
    const tokenizer = (provider && tokenizers.get(provider.id)) ?? fallbackTokenizer;
    readBody(request, limit, (body) => {
      void (async () => {
        const hits: Hits = {};
        let path = UNSCANNED;
        let verdict: Verdict;
        try {
          path = scan(decoded(rawPath), {});
          verdict = body.ok
            ? await judge({
                request,
                bytes: body.bytes,
                limit,
                model,
                url,
                hits,
                scan,
                tokenizer,
                detectors,
                map,
                ...(provider?.rewriteMedia !== undefined
                  ? { rewriteMedia: provider.rewriteMedia }
                  : {}),
                media,
                ...(options.vision === undefined ? {} : { vision: options.vision }),
                mediaCache,
                ...(provider?.injectNote !== undefined ? { injectNote: provider.injectNote } : {}),
                ...(options.sessionNote !== undefined ? { sessionNote: options.sessionNote } : {}),
              })
            : blocked(body.reason, false);
        } catch (error) {
          const collided =
            error instanceof PlaceholderCollisionError || error instanceof KeyCollisionError;
          verdict = blocked(
            collided ? 'two values produced one placeholder' : 'the scan failed',
            false,
          );
        }
        const decision: Decision = {
          host: target.host,
          method: String(request.method),
          path,
          action: verdict.action,
          reason: verdict.reason,
          hits,
          images: verdict.images,
          documents: verdict.documents,
          ...(verdict.stripped === undefined ? {} : { stripped: verdict.stripped }),
          ...(verdict.redacted === undefined ? {} : { redacted: verdict.redacted }),
          ...(verdict.extracted === undefined ? {} : { extracted: verdict.extracted }),
          thread: verdict.thread,
        };
        try {
          options.report(decision);
        } catch (error) {
          // A request that couldn't be recorded must not leave (B4); and an error thrown here would
          // otherwise go uncaught and take the proxy down.
          verdict = blocked((error as Error).message, verdict.thread);
        }
        const id = ++nextId;
        const { watch } = options;
        if (watch?.hasWatchers()) {
          const watched =
            verdict.action !== 'blocked' && verdict.outBody !== undefined
              ? provider?.inspectRequest?.(verdict.outBody)
              : undefined;
          watch.emit({
            type: 'out',
            id,
            time: now().toISOString(),
            ...(vendor === undefined ? {} : { provider: vendor.id }),
            model,
            decision: {
              ...decision,
              action: verdict.action,
              reason: verdict.reason,
            },
            ...(watched === undefined ? {} : { request: watched }),
          });
        }
        if (verdict.action !== 'blocked') {
          let relay: Relay | undefined;
          if (provider !== undefined) {
            if (watch === undefined) {
              relay = relays.get(provider.id);
            } else {
              const observe: ReplyObserver = {
                isActive: () => watch.hasWatchers(),
                onStart: () => {
                  watch.emit({
                    type: 'in-start',
                    id,
                    time: now().toISOString(),
                    provider: provider.id,
                    host: target.host,
                    path,
                  });
                },
                onDelta: (delta) => {
                  watch.emit({ type: 'in-delta', id, provider: provider.id, delta });
                },
                onEnd: () => {
                  watch.emit({
                    type: 'in-end',
                    id,
                    time: now().toISOString(),
                    provider: provider.id,
                  });
                },
              };
              relay = restoringRelay(map, options.trust, provider, observe);
            }
          }
          options.forward(request, response, target, {
            body: verdict.send,
            ...(relay !== undefined ? { headers: READABLE, relay } : {}),
          });
        } else if (body.ok) block(response, verdict.reason, false);
        else if (!body.gone) block(response, verdict.reason, true);
      })();
    });
  };
}
