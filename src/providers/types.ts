import type { TokenMap } from '../engine/token-map.ts';
import type { TrustOptions } from '../engine/trust.ts';
import type { MediaPolicy, MediaRewrite } from '../media.ts';
import type { ChunkRestorer } from '../reply.ts';

/** Embedded binary media kind counted in audit logs without tokenizing its payload. */
export type MediaKind = 'image' | 'document';

/** Structured outbound turn extracted from a post-tokenization model request for `amygdala watch` (#157). */
export interface WatchRequest {
  /** Whether this is a user turn, a tool-result round-trip, or a vendor internal helper call. */
  readonly kind: 'user' | 'tool_result' | 'internal';
  /** Short internal tag when `kind === 'internal'` (e.g. 'title', 'suggest', 'topic', 'checkpoint'). */
  readonly label?: string;
  /** Primary user or internal prompt text (placeholders only; zero content stripped). */
  readonly text?: string;
  /** Hook or system-injected context sent alongside the turn (placeholders only; zero content stripped). */
  readonly hooks?: readonly string[];
  /** Scrubbed tool results returned to the model (placeholders only; zero content stripped). */
  readonly toolResults?: readonly string[];
}

/** One pre-restore piece of an inbound model reply shown by `amygdala watch` (#157). */
export type WatchDelta =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'thinking' }
  | { readonly kind: 'tool_start'; readonly name: string }
  | { readonly kind: 'tool_args'; readonly text: string };

/** Pre-restore stream observer used by `amygdala watch` when watchers are connected (#157). */
export interface ChunkObserver {
  push(chunk: Buffer): void;
  end(): void;
}

/** What RequestTokenizer needs from a provider: which fields stay untouched and how media is counted. */
export interface RequestSchema {
  /** Blocks skipped as a whole (e.g. Claude's signed thinking blocks). */
  readonly isSignedBlock: (record: Readonly<Record<string, unknown>>) => boolean;
  /** Keys whose values stay untouched (e.g. signature, thoughtSignature, base64 data). */
  readonly isUntouchedKey: (record: Readonly<Record<string, unknown>>, key: string) => boolean;
  /** Returns 'image' or 'document' when `record` holds embedded binary media, else undefined. */
  readonly mediaKind: (record: Readonly<Record<string, unknown>>) => MediaKind | undefined;
}

/** How a provider restores placeholders in both streamed (SSE) and whole (JSON) model replies. */
export interface ReplyRestorer {
  readonly createStreamRestorer: (map: TokenMap, trust?: TrustOptions) => ChunkRestorer;
  readonly restoreWholeReply: (body: string, map: TokenMap, trust?: TrustOptions) => string;
  /** Observes a streamed (SSE) model reply before restoration for `amygdala watch` (#157). */
  readonly createStreamObserver?: (emit: (delta: WatchDelta) => void) => ChunkObserver;
  /** Observes a whole JSON model reply before restoration for `amygdala watch` (#157). */
  readonly observeWholeReply?: (body: string, emit: (delta: WatchDelta) => void) => void;
}

/** One CLI/API vendor that amygdala can intercept, tokenize, and restore (#158). */
export interface Provider extends RequestSchema, ReplyRestorer {
  readonly id: string;
  readonly displayName: string;
  /** Vendor name shown in unscanned-tunnel warnings (e.g. "Anthropic", "Google"). */
  readonly vendorName: string;
  readonly defaultInterceptHosts: readonly string[];
  /** Whether `host` belongs to this vendor (for unscanned-tunnel warnings). */
  readonly isVendorHost: (host: string) => boolean;
  /** Whether `(host, method, path)` is a model request whose body is tokenized and reply restored. */
  readonly isModelRequest: (host: string, method: string, path: string) => boolean;
  /** Optionally appends amygdala's session note into a parsed model request body (#158). */
  readonly injectNote?: (body: unknown, note: string) => unknown;
  /** Rewrites disallowed binary media blocks in a tokenized model request according to `policy`. */
  readonly rewriteMedia?: (body: unknown, policy: MediaPolicy) => MediaRewrite;
  /** Extracts the structured newest turn from a post-tokenization model request for `amygdala watch` (#157). */
  readonly inspectRequest?: (body: unknown) => WatchRequest | undefined;
}
