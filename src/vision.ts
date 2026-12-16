import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isRecord } from './engine/stream.ts';
import { runProcess, type Run } from './process.ts';

/** The local macOS Vision + PDFKit helper built by `npm run add-vision`. */
export const VISION_HELPER = fileURLToPath(new URL('../vision/amygdala-vision', import.meta.url));

/** Hard cap per helper call so a stalled OCR/PDF decode never hangs a proxy request. */
export const VISION_TIMEOUT_MS = 10_000;
/** Why local Vision/PDFKit isn't usable before the helper binary is compiled. */
export const VISION_NOT_BUILT = 'not built: npm run add-vision';
const EXIT_OK = 0;

/** Normalized Vision bounding box [x, y, width, height] in bottom-left 0..1 coordinates. */
export type NormalizedBox = readonly [number, number, number, number];

export interface OcrWord {
  readonly start: number;
  readonly end: number;
  readonly box: NormalizedBox;
}

export interface OcrLine {
  readonly text: string;
  readonly box: NormalizedBox;
  readonly words: readonly OcrWord[];
}

export interface OcrResult {
  readonly width: number;
  readonly height: number;
  readonly lines: readonly OcrLine[];
}

export interface PdfTextResult {
  readonly pages: number;
  readonly extractedPages: number;
  readonly truncated: boolean;
  readonly text: string;
}

/** The local Vision/PDFKit helper failed or returned unusable output; callers fail closed. */
export class VisionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'VisionError';
  }
}

export interface AsyncProcessResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type AsyncRun = (
  file: string,
  args: readonly string[],
  input: Buffer | string,
  timeoutMs: number,
) => Promise<AsyncProcessResult>;

/** Spawns a local helper asynchronously with stdin piped and a hard timeout. */
export function runProcessAsync(
  file: string,
  args: readonly string[],
  input: Buffer | string,
  timeoutMs = VISION_TIMEOUT_MS,
): Promise<AsyncProcessResult> {
  return new Promise((resolve) => {
    const child = spawn(file, [...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;
    const finish = (result: AsyncProcessResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ status: null, stdout: '', stderr: `timed out after ${String(timeoutMs)} ms` });
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      outChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      errChunks.push(chunk);
    });
    child.on('error', (error) => {
      finish({ status: null, stdout: '', stderr: error.message });
    });
    child.on('close', (status) => {
      finish({
        status,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

const isBox = (value: unknown): value is NormalizedBox =>
  Array.isArray(value) && value.length === 4 && value.every(isFiniteNumber);

const isOcrWord = (value: unknown): value is OcrWord =>
  isRecord(value) &&
  typeof value.start === 'number' &&
  typeof value.end === 'number' &&
  isBox(value.box);

const isOcrLine = (value: unknown): value is OcrLine =>
  isRecord(value) &&
  typeof value.text === 'string' &&
  isBox(value.box) &&
  Array.isArray(value.words) &&
  value.words.every(isOcrWord);

function parseJson(stdout: string, label: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch (error) {
    throw new VisionError(`${label}: helper returned invalid JSON`, { cause: error });
  }
}

const firstLine = (text: string): string => text.split('\n', 1)[0]?.trim() ?? '';

function requireOk(result: AsyncProcessResult, label: string): string {
  if (result.status !== EXIT_OK) {
    const why = firstLine(result.stderr) || `exit ${String(result.status)}`;
    throw new VisionError(`${label}: ${why}`);
  }
  return result.stdout;
}

/** Injectable surface for local macOS Vision OCR + pixel redaction + PDFKit text extraction. */
export interface VisionOps {
  available(): boolean;
  ocr(image: Buffer): Promise<OcrResult>;
  redact(imageBase64: string, boxes: readonly NormalizedBox[]): Promise<string>;
  pdfText(pdf: Buffer): Promise<PdfTextResult>;
}

/** Whether the compiled Vision helper is present and answers `available`. */
export function visionAvailable(helper = VISION_HELPER, run: Run = runProcess): boolean {
  if (!existsSync(helper)) return false;
  return run(helper, ['available']).status === EXIT_OK;
}

/** Real local Vision + PDFKit operations backed by `vision/amygdala-vision`. */
export function visionOps(
  helper = VISION_HELPER,
  runSync: Run = runProcess,
  runAsync: AsyncRun = runProcessAsync,
  timeoutMs = VISION_TIMEOUT_MS,
): VisionOps {
  const invoke = async (args: readonly string[], input: Buffer | string, label: string) => {
    if (!existsSync(helper)) throw new VisionError(`${label}: ${VISION_NOT_BUILT}`);
    return requireOk(await runAsync(helper, args, input, timeoutMs), label);
  };
  return {
    available: () => visionAvailable(helper, runSync),
    ocr: async (image) => {
      const parsed = parseJson(await invoke(['ocr'], image, 'ocr'), 'ocr');
      if (
        !isRecord(parsed) ||
        !isFiniteNumber(parsed.width) ||
        !isFiniteNumber(parsed.height) ||
        !Array.isArray(parsed.lines) ||
        !parsed.lines.every(isOcrLine)
      ) {
        throw new VisionError('ocr: helper returned a malformed OCR payload');
      }
      return { width: parsed.width, height: parsed.height, lines: parsed.lines };
    },
    redact: async (imageBase64, boxes) => {
      const payload = JSON.stringify({ image: imageBase64, boxes });
      const parsed = parseJson(await invoke(['redact'], payload, 'redact'), 'redact');
      if (!isRecord(parsed) || typeof parsed.data !== 'string' || parsed.data.length === 0) {
        throw new VisionError('redact: helper returned a malformed PNG payload');
      }
      return parsed.data;
    },
    pdfText: async (pdf) => {
      const parsed = parseJson(await invoke(['pdf-text'], pdf, 'pdf-text'), 'pdf-text');
      if (
        !isRecord(parsed) ||
        !isFiniteNumber(parsed.pages) ||
        !isFiniteNumber(parsed.extractedPages) ||
        typeof parsed.truncated !== 'boolean' ||
        typeof parsed.text !== 'string'
      ) {
        throw new VisionError('pdf-text: helper returned a malformed PDF payload');
      }
      return {
        pages: parsed.pages,
        extractedPages: parsed.extractedPages,
        truncated: parsed.truncated,
        text: parsed.text,
      };
    },
  };
}
