import type { MediaKind } from './providers/types.ts';

/** Phase 1 media protection actions (Phase 2 extends this with local OCR/extraction). */
export const MEDIA_ACTIONS = ['strip', 'allow'] as const;
export type MediaAction = (typeof MEDIA_ACTIONS)[number];

/** How outbound embedded binary media is handled on model requests. */
export interface MediaPolicy {
  /** Non-image binary blobs (PDF, audio, video, unknown MIME) anywhere in a model request. */
  readonly documents: MediaAction;
  /** Images returned inside tool results (tool_result / functionResponse turns). */
  readonly toolImages: MediaAction;
  /** Images attached directly by the user in a prompt turn. */
  readonly userImages: MediaAction;
}

/** Fail-closed defaults: strip all PDFs/documents and tool-read images; allow pasted screenshots. */
export const DEFAULT_MEDIA_POLICY: MediaPolicy = {
  documents: 'strip',
  toolImages: 'strip',
  userImages: 'allow',
};

/** Counts of embedded binary media blocks stripped from one outbound model request. */
export interface StrippedMedia {
  readonly images: number;
  readonly documents: number;
}

/** Result of applying a MediaPolicy to a tokenized model request body. */
export interface MediaRewrite {
  readonly body: unknown;
  readonly stripped: StrippedMedia;
}

/** Zero-stripped sentinel reused when a request carries no stripped media. */
export const NO_STRIPPED: StrippedMedia = { images: 0, documents: 0 };

/** Whether at least one binary media block was stripped from the request. */
export const hasStripped = (stripped: StrippedMedia): boolean =>
  stripped.images > 0 || stripped.documents > 0;

/** Decides whether one binary media block of `kind` is stripped under `policy`. */
export function shouldStripMedia(kind: MediaKind, fromTool: boolean, policy: MediaPolicy): boolean {
  if (kind === 'document') return policy.documents === 'strip';
  return (fromTool ? policy.toolImages : policy.userImages) === 'strip';
}

/** Static text notice substituted when a binary media block is stripped before leaving the laptop. */
export function strippedNotice(
  kind: MediaKind,
  mime: string | undefined,
  fromTool: boolean,
): string {
  const label = mime !== undefined && mime.length > 0 ? mime : kind;
  if (kind === 'document') {
    return `[${label} stripped by amygdala — extract text locally so amygdala can scan it]`;
  }
  return fromTool
    ? `[${label} stripped by amygdala — tool-read images are stripped by default]`
    : `[${label} stripped by amygdala]`;
}
