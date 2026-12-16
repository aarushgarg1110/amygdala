import { createHash } from 'node:crypto';
import type { Detector } from './engine/detector.ts';
import { OWN_KEY_DETECTOR } from './engine/detectors/own-key.ts';
import type { TokenMap } from './engine/token-map.ts';
import { tokenizeText } from './engine/tokenize.ts';
import type { MediaKind } from './providers/types.ts';
import type { NormalizedBox, OcrLine, VisionOps } from './vision.ts';

/** Phase 2 document actions: strip, local PDFKit text extract + scrub, or allow. */
export const DOCUMENT_ACTIONS = ['strip', 'extract', 'allow'] as const;
export type DocumentAction = (typeof DOCUMENT_ACTIONS)[number];

/** Phase 2 image actions: strip, local Apple Vision OCR + pixel black-box redact, or allow. */
export const IMAGE_ACTIONS = ['strip', 'redact', 'allow'] as const;
export type ImageAction = (typeof IMAGE_ACTIONS)[number];

/** Max cached OCR / PDF extraction outcomes kept per proxy instance. */
export const MAX_MEDIA_CACHE_ENTRIES = 128;

/** How outbound embedded binary media is handled on model requests. */
export interface MediaPolicy {
  /** Non-image binary blobs (PDF, audio, video, unknown MIME) anywhere in a model request. */
  readonly documents: DocumentAction;
  /** Images returned inside tool results (tool_result / functionResponse turns). */
  readonly toolImages: ImageAction;
  /** Images attached directly by the user in a prompt turn. */
  readonly userImages: ImageAction;
}

/** Which `[media]` keys were set explicitly in `config.toml`, for Hybrid default resolution. */
export interface MediaExplicit {
  readonly documents?: boolean;
  readonly toolImages?: boolean;
  readonly userImages?: boolean;
}

/** Fail-closed Phase 1 defaults when local Vision/PDFKit isn't built or enabled. */
export const DEFAULT_MEDIA_POLICY: MediaPolicy = {
  documents: 'strip',
  toolImages: 'strip',
  userImages: 'allow',
};

/**
 * Resolves the effective media policy under the Hybrid rule:
 * - When local Vision/PDFKit is available, unconfigured `documents` auto-upgrade to `"extract"`
 *   and unconfigured `userImages` auto-upgrade to `"redact"`, while `toolImages` stays `"strip"`
 *   unless explicitly configured.
 * - When Vision/PDFKit is unavailable, any `"extract"` or `"redact"` degrades fail-closed to `"strip"`.
 */
export function resolveMediaPolicy(
  policy: MediaPolicy,
  explicit: MediaExplicit,
  visionAvailable: boolean,
): MediaPolicy {
  if (!visionAvailable) {
    return {
      documents: policy.documents === 'extract' ? 'strip' : policy.documents,
      toolImages: policy.toolImages === 'redact' ? 'strip' : policy.toolImages,
      userImages: policy.userImages === 'redact' ? 'strip' : policy.userImages,
    };
  }
  return {
    documents: explicit.documents === true ? policy.documents : 'extract',
    toolImages: policy.toolImages,
    userImages: explicit.userImages === true ? policy.userImages : 'redact',
  };
}

/** Counts of embedded binary media blocks stripped from one outbound model request. */
export interface StrippedMedia {
  readonly images: number;
  readonly documents: number;
}

/** Counts of embedded images redacted in-place via local OCR pixel black-boxing. */
export interface RedactedMedia {
  readonly images: number;
  readonly boxes: number;
}

/** Counts of embedded PDFs replaced with locally extracted and scrubbed text. */
export interface ExtractedMedia {
  readonly documents: number;
}

/** Zero-stripped sentinel reused when a request carries no stripped media. */
export const NO_STRIPPED: StrippedMedia = { images: 0, documents: 0 };

/** Whether at least one binary media block was stripped from the request. */
export const hasStripped = (stripped: StrippedMedia): boolean =>
  stripped.images > 0 || stripped.documents > 0;

/** Whether at least one image was pixel-redacted. */
export const hasRedacted = (redacted: RedactedMedia): boolean => redacted.images > 0;

/** Whether at least one document had its text extracted and scrubbed. */
export const hasExtracted = (extracted: ExtractedMedia): boolean => extracted.documents > 0;

/** One binary media block handed by a provider to the shared media processor. */
export interface MediaItem {
  readonly kind: MediaKind;
  readonly mime: string | undefined;
  readonly data: string;
  readonly fromTool: boolean;
}

/** Action a provider applies back onto its own wire schema for one binary media block. */
export type MediaOutcome =
  | { readonly kind: 'keep' }
  | { readonly kind: 'strip'; readonly notice: string }
  | { readonly kind: 'extract'; readonly text: string }
  | {
      readonly kind: 'redact';
      readonly data: string;
      readonly mimeType: string;
      readonly boxes: number;
    };

export type MediaHandler = (item: MediaItem) => Promise<MediaOutcome>;

/** Raised when OCR or PDF extraction detects amygdala's own key inside media (blocks request). */
export class OwnKeyMediaError extends Error {
  constructor() {
    super("it holds amygdala's own key");
    this.name = 'OwnKeyMediaError';
  }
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

/** Maps all detector matches on one OCR line to tight word bounding boxes (line box fallback). */
export function boxesForLine(
  line: OcrLine,
  detectors: readonly Detector[],
): { readonly boxes: readonly NormalizedBox[]; readonly hits: Readonly<Record<string, number>> } {
  const hits: Record<string, number> = {};
  const boxes: NormalizedBox[] = [];
  const usedWords = new Set<number>();
  let usedLineBox = false;
  for (const detector of detectors) {
    const matches = detector.find(line.text);
    if (matches.length === 0) continue;
    if (detector.name === OWN_KEY_DETECTOR) throw new OwnKeyMediaError();
    hits[detector.name] = (hits[detector.name] ?? 0) + matches.length;
    for (const match of matches) {
      let matchedWord = false;
      for (let i = 0; i < line.words.length; i += 1) {
        const word = line.words[i];
        if (word !== undefined && word.start < match.end && word.end > match.start) {
          matchedWord = true;
          if (!usedWords.has(i)) {
            usedWords.add(i);
            boxes.push(word.box);
          }
        }
      }
      if (!matchedWord && !usedLineBox) {
        usedLineBox = true;
        boxes.push(line.box);
      }
    }
  }
  return { boxes, hits };
}

interface CachedOutcome {
  readonly outcome: MediaOutcome;
  readonly hits: Readonly<Record<string, number>>;
}

/** Content-hashed LRU cache of media OCR/PDF outcomes, invalidated when detector revisions change. */
export class MediaCache {
  readonly #maxEntries: number;
  readonly #entries = new Map<string, CachedOutcome>();
  #revision = '';

  constructor(maxEntries = MAX_MEDIA_CACHE_ENTRIES) {
    this.#maxEntries = maxEntries;
  }

  syncRevision(detectors: readonly Detector[]): void {
    const rev = detectors.map((detector) => String(detector.revision?.() ?? 0)).join();
    if (rev !== this.#revision) {
      this.#entries.clear();
      this.#revision = rev;
    }
  }

  get(key: string): CachedOutcome | undefined {
    const value = this.#entries.get(key);
    if (value === undefined) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, value);
    return value;
  }

  set(key: string, value: CachedOutcome): void {
    if (this.#entries.has(key)) this.#entries.delete(key);
    this.#entries.set(key, value);
    if (this.#entries.size > this.#maxEntries) {
      for (const oldest of this.#entries.keys()) {
        this.#entries.delete(oldest);
        break;
      }
    }
  }
}

export interface MediaProcessorOptions {
  readonly policy: MediaPolicy;
  readonly detectors: readonly Detector[];
  readonly map: TokenMap;
  readonly vision?: VisionOps;
  readonly cache?: MediaCache;
}

export interface MediaSummary {
  readonly stripped: StrippedMedia;
  readonly redacted: RedactedMedia;
  readonly extracted: ExtractedMedia;
  readonly hits: Readonly<Record<string, number>>;
}

export interface MediaProcessor {
  readonly handle: MediaHandler;
  readonly summary: () => MediaSummary;
}

function addHits(into: Record<string, number>, from: Readonly<Record<string, number>>): void {
  for (const [name, count] of Object.entries(from)) {
    into[name] = (into[name] ?? 0) + count;
  }
}

const cacheKeyFor = (item: MediaItem, action: string): string =>
  `${createHash('sha256').update(item.data).digest('hex')}:${action}:${item.mime ?? ''}:${item.fromTool ? '1' : '0'}`;

const isPdfMime = (mime: string | undefined): boolean =>
  mime?.trim().toLowerCase() === 'application/pdf';

/** Creates a per-request media handler that enforces `policy`, updates tallies, and fails closed. */
export function createMediaProcessor(options: MediaProcessorOptions): MediaProcessor {
  const { policy, detectors, map, vision, cache } = options;
  cache?.syncRevision(detectors);
  const stripped = { images: 0, documents: 0 };
  const redacted = { images: 0, boxes: 0 };
  const extracted = { documents: 0 };
  const hits: Record<string, number> = {};

  const recordOutcome = (
    item: MediaItem,
    outcome: MediaOutcome,
    itemHits: Readonly<Record<string, number>>,
  ) => {
    addHits(hits, itemHits);
    if (outcome.kind === 'strip') {
      if (item.kind === 'image') stripped.images += 1;
      else stripped.documents += 1;
    } else if (outcome.kind === 'redact') {
      redacted.images += 1;
      redacted.boxes += outcome.boxes;
    } else if (outcome.kind === 'extract') {
      extracted.documents += 1;
    }
    return outcome;
  };

  const stripOf = (item: MediaItem): MediaOutcome => ({
    kind: 'strip',
    notice: strippedNotice(item.kind, item.mime, item.fromTool),
  });

  const handle: MediaHandler = async (item) => {
    const action =
      item.kind === 'document'
        ? policy.documents
        : item.fromTool
          ? policy.toolImages
          : policy.userImages;
    if (action === 'allow') return { kind: 'keep' };
    if (action === 'strip') return recordOutcome(item, stripOf(item), {});
    if (vision === undefined) return recordOutcome(item, stripOf(item), {});

    const key = cacheKeyFor(item, action);
    const cached = cache?.get(key);
    if (cached !== undefined) return recordOutcome(item, cached.outcome, cached.hits);

    if (action === 'extract') {
      if (!isPdfMime(item.mime)) return recordOutcome(item, stripOf(item), {});
      try {
        const pdf = await vision.pdfText(Buffer.from(item.data, 'base64'));
        if (pdf.text.trim().length === 0) return recordOutcome(item, stripOf(item), {});
        const scanned = tokenizeText(pdf.text, detectors, map);
        if ((scanned.hits[OWN_KEY_DETECTOR] ?? 0) > 0) throw new OwnKeyMediaError();
        const suffix = pdf.truncated ? ', truncated' : '';
        const pagesLabel = `${String(pdf.pages)} page${pdf.pages === 1 ? '' : 's'}${suffix}`;
        const outcome: MediaOutcome = {
          kind: 'extract',
          text: `[application/pdf extracted & scrubbed by amygdala (${pagesLabel})]\n${scanned.text}`,
        };
        cache?.set(key, { outcome, hits: scanned.hits });
        return recordOutcome(item, outcome, scanned.hits);
      } catch (error) {
        if (error instanceof OwnKeyMediaError) throw error;
        return recordOutcome(item, stripOf(item), {});
      }
    }

    // action === 'redact' on an image
    try {
      const ocr = await vision.ocr(Buffer.from(item.data, 'base64'));
      const boxes: NormalizedBox[] = [];
      const itemHits: Record<string, number> = {};
      for (const line of ocr.lines) {
        const found = boxesForLine(line, detectors);
        boxes.push(...found.boxes);
        addHits(itemHits, found.hits);
      }
      if (boxes.length === 0) {
        const outcome: MediaOutcome = { kind: 'keep' };
        cache?.set(key, { outcome, hits: {} });
        return outcome;
      }
      const data = await vision.redact(item.data, boxes);
      const outcome: MediaOutcome = {
        kind: 'redact',
        data,
        mimeType: 'image/png',
        boxes: boxes.length,
      };
      cache?.set(key, { outcome, hits: itemHits });
      return recordOutcome(item, outcome, itemHits);
    } catch (error) {
      if (error instanceof OwnKeyMediaError) throw error;
      return recordOutcome(item, stripOf(item), {});
    }
  };

  return {
    handle,
    summary: () => ({
      stripped: { ...stripped },
      redacted: { ...redacted },
      extracted: { ...extracted },
      hits: { ...hits },
    }),
  };
}
