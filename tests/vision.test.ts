import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { ConfigError, parseConfig } from '../src/config.ts';
import type { Detector } from '../src/engine/detector.ts';
import { createOwnKeyDetector } from '../src/engine/detectors/own-key.ts';
import { createPatternDetector } from '../src/engine/detectors/pattern.ts';
import { TokenMap } from '../src/engine/token-map.ts';
import type { Forward, Outgoing, Target } from '../src/intercept.ts';
import {
  boxesForLine,
  createMediaProcessor,
  DEFAULT_MEDIA_POLICY,
  MediaCache,
  OwnKeyMediaError,
  resolveMediaPolicy,
  type MediaPolicy,
} from '../src/media.ts';
import { agyProvider } from '../src/providers/agy.ts';
import { claudeProvider } from '../src/providers/claude.ts';
import { createScrubber, type Decision } from '../src/scrub.ts';
import { logLine } from '../src/serve.ts';
import {
  runProcessAsync,
  VISION_HELPER,
  VISION_NOT_BUILT,
  visionAvailable,
  VisionError,
  visionOps,
  type AsyncRun,
  type NormalizedBox,
  type OcrResult,
  type PdfTextResult,
  type VisionOps,
} from '../src/vision.ts';

const KEY = new Uint8Array(32).fill(23);
const KEY_HEX = Buffer.from(KEY).toString('hex');
const DETECTOR = createPatternDetector({
  kind: 'pattern',
  name: 'customer-id',
  prefix: 'CUST',
  pattern: 'CUST-\\d{4,}',
});
const CONFIG_HEADER = `[[detectors]]
kind = "pattern"
name = "customer-id"
prefix = "CUST"
pattern = 'CUST-\\d{4,}'
`;

function fakeReq(
  method: string,
  url: string,
  body: Buffer,
  headers: Record<string, string> = { 'content-type': 'application/json' },
): http.IncomingMessage {
  const req = new EventEmitter() as http.IncomingMessage;
  req.method = method;
  req.url = url;
  req.headers = headers;
  req.rawHeaders = Object.entries(headers).flat();
  queueMicrotask(() => {
    req.emit('data', body);
    req.emit('end');
  });
  return req;
}

function fakeRes() {
  let statusCode = 0;
  let body = '';
  let resolveDone: (() => void) | undefined;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const res = new EventEmitter() as http.ServerResponse;
  res.writeHead = (code: number) => {
    statusCode = code;
    return res;
  };
  res.end = ((chunk?: string | Buffer) => {
    if (chunk !== undefined) body += chunk.toString();
    resolveDone?.();
    return res;
  }) as typeof res.end;
  return { res, done, read: () => ({ statusCode, body }) };
}

async function scrubOnce(options: {
  readonly host: string;
  readonly path: string;
  readonly body: unknown;
  readonly media?: MediaPolicy;
  readonly vision?: VisionOps;
}): Promise<{ readonly decision: Decision; readonly status: number; readonly sentRaw: Buffer }> {
  let decision: Decision | undefined;
  let sentRaw: Buffer = Buffer.alloc(0);
  const forward: Forward = (req, response, target: Target, outgoing?: Outgoing) => {
    expect(req.method).toBe('POST');
    expect(target.host).toBe(options.host);
    sentRaw = outgoing?.body ?? Buffer.alloc(0);
    response.writeHead(200).end('ok');
  };
  const handler = createScrubber({
    key: KEY,
    detectors: [DETECTOR],
    forward,
    report: (d) => {
      decision = d;
    },
    ...(options.media === undefined ? {} : { media: options.media }),
    ...(options.vision === undefined ? {} : { vision: options.vision }),
  });
  const req = fakeReq('POST', options.path, Buffer.from(JSON.stringify(options.body), 'utf8'));
  const resObj = fakeRes();
  handler(req, resObj.res, { host: options.host, port: 443 });
  await resObj.done;
  if (decision === undefined) throw new Error('decision was not reported');
  return { decision, status: resObj.read().statusCode, sentRaw };
}

function fakeVision(overrides: Partial<VisionOps> = {}): VisionOps {
  return {
    available: () => true,
    ocr: () => Promise.resolve({ width: 400, height: 200, lines: [] }),
    redact: () => Promise.resolve('UkVEQUNURUQ='),
    pdfText: () => Promise.resolve({ pages: 1, extractedPages: 1, truncated: false, text: '' }),
    ...overrides,
  };
}

function makeSyntheticPdf(lineText: string): Buffer {
  const stream = Buffer.from(`BT /F1 18 Tf 72 720 Td (${lineText}) Tj ET`, 'utf8');
  const objs = [
    Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'),
    Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n'),
    Buffer.from(
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    ),
    Buffer.concat([
      Buffer.from(`4 0 obj\n<< /Length ${String(stream.length)} >>\nstream\n`),
      stream,
      Buffer.from('\nendstream\nendobj\n'),
    ]),
    Buffer.from('5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n'),
  ];
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n')];
  let offset = chunks[0]?.length ?? 0;
  const offsets: number[] = [];
  for (const obj of objs) {
    offsets.push(offset);
    chunks.push(obj);
    offset += obj.length;
  }
  const xrefPos = offset;
  let xref = `xref\n0 ${String(objs.length + 1)}\n0000000000 65535 f \n`;
  for (const off of offsets) xref += `${String(off).padStart(10, '0')} 00000 n \n`;
  xref += `trailer\n<< /Size ${String(objs.length + 1)} /Root 1 0 R >>\nstartxref\n${String(xrefPos)}\n%%EOF\n`;
  chunks.push(Buffer.from(xref));
  return Buffer.concat(chunks);
}

// Phase 2 media protection spec table (Apple Vision OCR pixel redaction + PDFKit text extraction).
describe('media protection phase 2', () => {
  describe('vision helper and media handler', () => {
    test('forwards clean PNG byte-for-byte with zero re-encode when OCR finds no detector hits (1)', async () => {
      let redactCalls = 0;
      const vision = fakeVision({
        ocr: () =>
          Promise.resolve({
            width: 600,
            height: 220,
            lines: [
              {
                text: 'Parity Plot: RMSE = 0.33',
                box: [0.05, 0.6, 0.5, 0.14],
                words: [{ start: 0, end: 24, box: [0.05, 0.6, 0.5, 0.14] }],
              },
            ],
          }),
        redact: () => {
          redactCalls += 1;
          return Promise.resolve('SHOULD_NOT_BE_CALLED');
        },
      });
      const body = {
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'image',
                source: { type: 'base64', media_type: 'image/png', data: 'Q0xFQU5QTkc=' },
              },
            ],
          },
        ],
      };

      const res = await scrubOnce({
        host: 'api.anthropic.com',
        path: '/v1/messages',
        body,
        vision,
      });
      expect(redactCalls).toBe(0);
      expect(res.decision.action).toBe('forwarded');
      expect(res.decision.redacted).toBeUndefined();
      expect(res.decision.stripped).toBeUndefined();
      expect(res.sentRaw.toString('utf8')).toContain('Q0xFQU5QTkc=');
    });

    test('redacts matched OCR bounding boxes into opaque black boxes on PNG and records hits and redacted counts (2)', async () => {
      const seenBoxes: (readonly NormalizedBox[])[] = [];
      const lineBox: NormalizedBox = [0.05, 0.2, 0.6, 0.15];
      const wordBox: NormalizedBox = [0.22, 0.2, 0.28, 0.15];
      const ocrResult: OcrResult = {
        width: 600,
        height: 220,
        lines: [
          {
            text: 'Outlier: CUST-0001 (high)',
            box: lineBox,
            words: [
              { start: 0, end: 8, box: [0.05, 0.2, 0.16, 0.15] },
              { start: 9, end: 18, box: wordBox },
              { start: 19, end: 25, box: [0.51, 0.2, 0.14, 0.15] },
            ],
          },
          // Line without word boxes falls back to the full line box (fail-closed)
          {
            text: 'CUST-0002',
            box: [0.1, 0.1, 0.2, 0.1],
            words: [],
          },
        ],
      };
      const vision = fakeVision({
        ocr: () => Promise.resolve(ocrResult),
        redact: (img, boxes) => {
          expect(img.length).toBeGreaterThan(0);
          seenBoxes.push(boxes);
          return Promise.resolve('UkVEQUNURURQTkc=');
        },
      });

      // 2a. Claude user image (auto-upgraded to redact via Hybrid) + unwrapped base64 image
      const claudeRes = await scrubOnce({
        host: 'api.anthropic.com',
        path: '/v1/messages',
        body: {
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'image',
                  source: { type: 'base64', media_type: 'image/jpeg', data: 'UkFXSlBFRw==' },
                },
                { type: 'base64', media_type: 'image/png', data: 'VW53cmFwcGVk' },
              ],
            },
          ],
        },
        vision,
      });
      expect(seenBoxes[0]).toEqual([wordBox, [0.1, 0.1, 0.2, 0.1]]);
      expect(claudeRes.decision).toMatchObject({
        action: 'tokenized',
        hits: { 'pattern:customer-id': 4 },
        images: 2,
        redacted: { images: 2, boxes: 4 },
      });
      const sentClaude = JSON.parse(claudeRes.sentRaw.toString('utf8')) as {
        messages: [
          { content: [{ source: { media_type: string; data: string } }, { data: string }] },
        ];
      };
      expect(sentClaude.messages[0].content[0].source).toEqual({
        type: 'base64',
        media_type: 'image/png',
        data: 'UkVEQUNURURQTkc=',
      });
      expect(sentClaude.messages[0].content[1].data).toBe('UkVEQUNURURQTkc=');

      // 2b. Agy tool image in functionResponse.parts (when toolImages="redact") + user top-level image
      const agyRes = await scrubOnce({
        host: 'daily-cloudcode-pa.googleapis.com',
        path: '/v1internal:streamGenerateContent?alt=sse',
        media: { documents: 'extract', toolImages: 'redact', userImages: 'redact' },
        vision,
        body: {
          request: {
            contents: [
              {
                role: 'user',
                parts: [
                  {
                    functionResponse: {
                      name: 'read_file',
                      response: { output: 'Showing binary file of type image/png' },
                      parts: [
                        { inlineData: { mimeType: 'image/png', data: 'VF9QTkc=' } },
                        { inline_data: { mime_type: 'image/jpeg', data: 'VF9KUEc=' } },
                      ],
                    },
                  },
                ],
              },
              {
                role: 'user',
                parts: [{ mimeType: 'image/png', data: 'U19QTkc=' }],
              },
            ],
          },
        },
      });
      expect(agyRes.decision).toMatchObject({
        action: 'tokenized',
        redacted: { images: 3, boxes: 6 },
      });
      const sentAgy = agyRes.sentRaw.toString('utf8');
      expect(sentAgy).toContain('UkVEQUNURURQTkc=');
      expect(sentAgy).not.toContain('VF9QTkc=');
      expect(sentAgy).not.toContain('U19QTkc=');

      // boxesForLine deduplicates a single word matched by two overlapping detectors
      const secondDetector = createPatternDetector({
        kind: 'pattern',
        name: 'dup',
        prefix: 'DUP',
        pattern: 'CUST-0001',
      });
      const firstLine = ocrResult.lines[0];
      if (firstLine === undefined) throw new Error('expected first OCR line');
      const dedup = boxesForLine(firstLine, [DETECTOR, secondDetector]);
      expect(dedup.boxes).toEqual([wordBox]);
      expect(dedup.hits).toEqual({ 'pattern:customer-id': 1, 'pattern:dup': 1 });

      // logLine formats redacted_images and extracted_documents
      const formatted = logLine(
        {
          ...agyRes.decision,
          redacted: { images: 1, boxes: 2 },
          extracted: { documents: 1 },
        },
        new Date('2026-12-16T00:00:00.000Z'),
      );
      expect(formatted).toContain('redacted_images=1(2) extracted_documents=1');
    });

    test('blocks the whole request fail-closed when OCR text holds amygdala own key (3)', async () => {
      const visionOcrKey = fakeVision({
        ocr: () =>
          Promise.resolve({
            width: 300,
            height: 100,
            lines: [{ text: `leaked ${KEY_HEX}`, box: [0, 0, 1, 1], words: [] }],
          }),
      });
      const resOcr = await scrubOnce({
        host: 'api.anthropic.com',
        path: '/v1/messages',
        vision: visionOcrKey,
        body: {
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'image',
                  source: { type: 'base64', media_type: 'image/png', data: 'S0VZX0lN大幅' },
                },
              ],
            },
          ],
        },
      });
      expect(resOcr.status).toBe(400);
      expect(resOcr.decision).toMatchObject({
        action: 'blocked',
        reason: "it holds amygdala's own key",
      });

      // Same invariant when PDFKit extracted text contains amygdala's own key
      const visionPdfKey = fakeVision({
        pdfText: () =>
          Promise.resolve({ pages: 1, extractedPages: 1, truncated: false, text: KEY_HEX }),
      });
      const resPdf = await scrubOnce({
        host: 'api.anthropic.com',
        path: '/v1/messages',
        vision: visionPdfKey,
        body: {
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'document',
                  source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' },
                },
              ],
            },
          ],
        },
      });
      expect(resPdf.status).toBe(400);
      expect(resPdf.decision).toMatchObject({
        action: 'blocked',
        reason: "it holds amygdala's own key",
      });

      // Direct boxesForLine throws OwnKeyMediaError
      expect(() =>
        boxesForLine({ text: KEY_HEX, box: [0, 0, 1, 1], words: [] }, [createOwnKeyDetector(KEY)]),
      ).toThrow(OwnKeyMediaError);
    });

    test('extracts PDF text via PDFKit, scrubs all detectors, and replaces raw PDF with scrubbed text for both agy and claude (4)', async () => {
      const pdfResult: PdfTextResult = {
        pages: 3,
        extractedPages: 3,
        truncated: true,
        text: '==Page 1==\nCompound CUST-0001 IC50 = 12 nM',
      };
      const vision = fakeVision({ pdfText: () => Promise.resolve(pdfResult) });

      // 4a. Agy functionResponse.parts PDF + top-level user PDF
      const agyRes = await scrubOnce({
        host: 'daily-cloudcode-pa.googleapis.com',
        path: '/v1internal:streamGenerateContent?alt=sse',
        vision,
        body: {
          request: {
            contents: [
              {
                role: 'user',
                parts: [
                  {
                    functionResponse: {
                      name: 'read_file',
                      response: { output: 'Showing binary file of type application/pdf' },
                      parts: [
                        { inlineData: { mimeType: 'application/pdf', data: 'JVBERi0xLjQ=' } },
                      ],
                    },
                  },
                ],
              },
              {
                role: 'user',
                parts: [{ inlineData: { mimeType: 'application/pdf', data: 'JVBERi0xLjU=' } }],
              },
            ],
          },
        },
      });
      const sentAgy = agyRes.sentRaw.toString('utf8');
      expect(sentAgy).not.toContain('CUST-0001');
      expect(sentAgy).not.toContain('JVBERi0xLjQ=');
      expect(sentAgy).toContain(
        '[application/pdf extracted & scrubbed by amygdala (3 pages, truncated)]',
      );
      expect(sentAgy).toMatch(/Compound CUST_[a-z2-7]{12} IC50 = 12 nM/);
      expect(agyRes.decision).toMatchObject({
        action: 'tokenized',
        hits: { 'pattern:customer-id': 2 },
        documents: 2,
        extracted: { documents: 2 },
      });

      // 4b. Claude tool_result PDF (single page -> singular "1 page")
      const singlePageVision = fakeVision({
        pdfText: () =>
          Promise.resolve({
            pages: 1,
            extractedPages: 1,
            truncated: false,
            text: '==Page 1==\nSynthetic CUST-0001',
          }),
      });
      const claudeRes = await scrubOnce({
        host: 'api.anthropic.com',
        path: '/v1/messages',
        vision: singlePageVision,
        body: {
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'toolu_pdf',
                  content: [
                    {
                      type: 'document',
                      source: {
                        type: 'base64',
                        media_type: 'application/pdf',
                        data: 'JVBERi0xLjQ=',
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
      });
      const sentClaude = claudeRes.sentRaw.toString('utf8');
      expect(sentClaude).not.toContain('CUST-0001');
      expect(sentClaude).not.toContain('JVBERi0xLjQ=');
      expect(sentClaude).toContain('[application/pdf extracted & scrubbed by amygdala (1 page)]');
      expect(claudeRes.decision).toMatchObject({
        action: 'tokenized',
        hits: { 'pattern:customer-id': 1 },
        extracted: { documents: 1 },
      });
    });

    test('fails closed to Phase 1 strip notice for image-only PDFs with zero extractable text (5)', async () => {
      const vision = fakeVision({
        pdfText: () =>
          Promise.resolve({ pages: 2, extractedPages: 0, truncated: false, text: '   ' }),
      });
      const res = await scrubOnce({
        host: 'api.anthropic.com',
        path: '/v1/messages',
        vision,
        body: {
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'document',
                  source: { type: 'base64', media_type: 'application/pdf', data: 'U0NBTk5FRA==' },
                },
              ],
            },
          ],
        },
      });
      expect(res.sentRaw.toString('utf8')).not.toContain('U0NBTk5FRA==');
      expect(res.sentRaw.toString('utf8')).toContain('application/pdf stripped by amygdala');
      expect(res.decision).toMatchObject({
        action: 'tokenized',
        stripped: { images: 0, documents: 1 },
      });
      expect(res.decision.extracted).toBeUndefined();
    });

    test('fails closed to Phase 1 strip notice for non-PDF documents under documents=extract (6)', async () => {
      let pdfCalls = 0;
      const vision = fakeVision({
        pdfText: () => {
          pdfCalls += 1;
          return Promise.resolve({ pages: 1, extractedPages: 1, truncated: false, text: 'no' });
        },
      });
      const res = await scrubOnce({
        host: 'daily-cloudcode-pa.googleapis.com',
        path: '/v1internal:streamGenerateContent?alt=sse',
        vision,
        body: {
          request: {
            contents: [
              {
                role: 'user',
                parts: [{ inlineData: { mimeType: 'audio/mp3', data: 'SUQz' } }],
              },
            ],
          },
        },
      });
      expect(pdfCalls).toBe(0);
      expect(res.sentRaw.toString('utf8')).toContain('audio/mp3 stripped by amygdala');
      expect(res.decision.stripped).toEqual({ images: 0, documents: 1 });
    });

    test('fails closed to Phase 1 strip notice when vision helper is missing, crashes, times out, or input is corrupt (7)', async () => {
      // 7a. Vision helper throws VisionError on OCR and PDF -> both fail closed to strip
      const failingVision = fakeVision({
        ocr: () => Promise.reject(new VisionError('ocr: helper crashed')),
        pdfText: () => Promise.reject(new VisionError('pdf-text: timed out')),
      });
      const res = await scrubOnce({
        host: 'api.anthropic.com',
        path: '/v1/messages',
        vision: failingVision,
        body: {
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'image',
                  source: { type: 'base64', media_type: 'image/png', data: 'QkFEUE5H' },
                },
                {
                  type: 'document',
                  source: { type: 'base64', media_type: 'application/pdf', data: 'QkFEUERG' },
                },
              ],
            },
          ],
        },
      });
      expect(res.sentRaw.toString('utf8')).not.toContain('QkFEUE5H');
      expect(res.sentRaw.toString('utf8')).not.toContain('QkFEUERG');
      expect(res.decision.stripped).toEqual({ images: 1, documents: 1 });

      // 7b. visionOps unit coverage: missing binary, non-zero exit, invalid JSON, malformed shapes
      const missingPath = '/nonexistent/amygdala-vision-missing';
      expect(visionAvailable(missingPath)).toBe(false);
      await expect(visionOps(missingPath).ocr(Buffer.from('x'))).rejects.toThrow(VISION_NOT_BUILT);

      // Use existing file path (this test file) with mocked sync & async runners
      const existingFile = new URL(import.meta.url).pathname;
      expect(
        visionAvailable(existingFile, () => ({ status: 0, stdout: 'available\n', stderr: '' })),
      ).toBe(true);
      expect(visionAvailable(existingFile, () => ({ status: 1, stdout: '', stderr: 'no' }))).toBe(
        false,
      );

      const mockOps = (fn: AsyncRun) =>
        visionOps(existingFile, () => ({ status: 0, stdout: '', stderr: '' }), fn);

      await expect(
        mockOps(() => Promise.resolve({ status: 2, stdout: '', stderr: 'corrupt image\n' })).ocr(
          Buffer.from('x'),
        ),
      ).rejects.toThrow(/ocr: corrupt image/);

      await expect(
        mockOps(() => Promise.resolve({ status: null, stdout: '', stderr: '' })).ocr(
          Buffer.from('x'),
        ),
      ).rejects.toThrow(/ocr: exit null/);

      await expect(
        mockOps(() => Promise.resolve({ status: 0, stdout: 'not-json', stderr: '' })).ocr(
          Buffer.from('x'),
        ),
      ).rejects.toThrow(/invalid JSON/);

      await expect(
        mockOps(() => Promise.resolve({ status: 0, stdout: '{"width":10}', stderr: '' })).ocr(
          Buffer.from('x'),
        ),
      ).rejects.toThrow(/malformed OCR payload/);

      await expect(
        mockOps(() => Promise.resolve({ status: 0, stdout: '{"data":""}', stderr: '' })).redact(
          'AAAA',
          [],
        ),
      ).rejects.toThrow(/malformed PNG payload/);

      await expect(
        mockOps(() => Promise.resolve({ status: 0, stdout: '{"pages":1}', stderr: '' })).pdfText(
          Buffer.from('x'),
        ),
      ).rejects.toThrow(/malformed PDF payload/);

      const goodOps = mockOps((file, args) => {
        expect(file).toBe(existingFile);
        if (args[0] === 'ocr') {
          return Promise.resolve({
            status: 0,
            stdout: JSON.stringify({
              width: 100,
              height: 50,
              lines: [
                {
                  text: 'hi',
                  box: [0, 0, 1, 1],
                  words: [{ start: 0, end: 2, box: [0, 0, 1, 1] }],
                },
              ],
            }),
            stderr: '',
          });
        }
        if (args[0] === 'redact') {
          return Promise.resolve({ status: 0, stdout: '{"data":"UE5H"}', stderr: '' });
        }
        return Promise.resolve({
          status: 0,
          stdout: JSON.stringify({ pages: 1, extractedPages: 1, truncated: false, text: 'hello' }),
          stderr: '',
        });
      });
      expect((await goodOps.ocr(Buffer.from('x'))).width).toBe(100);
      expect(await goodOps.redact('AAAA', [[0, 0, 1, 1]])).toBe('UE5H');
      expect((await goodOps.pdfText(Buffer.from('x'))).text).toBe('hello');

      // 7c. runProcessAsync: real spawn error + timeout + normal exit
      const badSpawn = await runProcessAsync('/nonexistent-binary-amygdala-test', [], '', 1000);
      expect(badSpawn.status).toBeNull();
      const okSpawn = await runProcessAsync(
        process.execPath,
        ['-e', 'process.stdin.pipe(process.stdout)'],
        'ping',
        5000,
      );
      expect(okSpawn).toEqual({ status: 0, stdout: 'ping', stderr: '' });
      const timedOut = await runProcessAsync(
        process.execPath,
        ['-e', 'setTimeout(() => {}, 5000)'],
        '',
        40,
      );
      expect(timedOut.status).toBeNull();
      expect(timedOut.stderr).toContain('timed out');

      // 7d. Explicit policy 'extract'/'redact' with vision=undefined fails closed to strip
      const proc = createMediaProcessor({
        policy: { documents: 'extract', toolImages: 'redact', userImages: 'redact' },
        detectors: [DETECTOR],
        map: new TokenMap(KEY),
      });
      const out = await proc.handle({
        kind: 'document',
        mime: 'application/pdf',
        data: 'AAAA',
        fromTool: true,
      });
      expect(out.kind).toBe('strip');
    });

    test('caches OCR and PDF results by content hash and invalidates when detector revision changes (8)', async () => {
      let ocrCalls = 0;
      let rev = 0;
      const switchDetector: Detector = {
        name: 'test:rev',
        prefix: 'REV',
        revision: () => rev,
        find: (text) => {
          const at = text.indexOf('SECRET-1');
          return rev > 0 && at >= 0 ? [{ start: at, end: at + 8, canonical: 'SECRET-1' }] : [];
        },
      };
      const vision = fakeVision({
        ocr: () => {
          ocrCalls += 1;
          return Promise.resolve({
            width: 100,
            height: 50,
            lines: [{ text: 'see SECRET-1', box: [0, 0, 1, 1], words: [] }],
          });
        },
      });
      const cache = new MediaCache(2);
      const map = new TokenMap(KEY);
      const policy: MediaPolicy = {
        documents: 'extract',
        toolImages: 'redact',
        userImages: 'redact',
      };
      const runImg = async (data: string) => {
        const proc = createMediaProcessor({
          policy,
          detectors: [switchDetector],
          map,
          vision,
          cache,
        });
        return proc.handle({ kind: 'image', mime: 'image/png', data, fromTool: false });
      };

      // Turn 1 + Turn 2: same image hits cache (1 OCR call total)
      expect((await runImg('SU1HX0E=')).kind).toBe('keep');
      expect((await runImg('SU1HX0E=')).kind).toBe('keep');
      expect(ocrCalls).toBe(1);

      // LRU eviction past maxEntries=2
      await runImg('SU1HX0I=');
      await runImg('SU1HX0E='); // refresh A
      await runImg('SU1HX0M='); // evicts B
      const beforeB = ocrCalls;
      await runImg('SU1HX0I='); // B recomputed
      expect(ocrCalls).toBe(beforeB + 1);

      // Revision bump invalidates cache -> now SECRET-1 is detected and redacted!
      rev = 1;
      const afterRev = await runImg('SU1HX0E=');
      expect(afterRev.kind).toBe('redact');
    });
  });

  describe('hybrid policy and config validation', () => {
    test('validates [media] extract/redact choices and resolves Hybrid defaults when vision helper is available (9)', () => {
      const defaults = parseConfig(CONFIG_HEADER, '/data/config.toml');
      expect(defaults.media).toEqual(DEFAULT_MEDIA_POLICY);
      expect(defaults.mediaExplicit).toEqual({});

      // Hybrid with vision available: unconfigured documents -> extract, userImages -> redact, toolImages stays strip
      expect(resolveMediaPolicy(defaults.media, defaults.mediaExplicit, true)).toEqual({
        documents: 'extract',
        toolImages: 'strip',
        userImages: 'redact',
      });

      // Explicit user overrides respected under Hybrid
      const explicit = parseConfig(
        `${CONFIG_HEADER}[media]\ndocuments = "strip"\ntool_images = "redact"\nuser_images = "allow"\n`,
        '/data/config.toml',
      );
      expect(resolveMediaPolicy(explicit.media, explicit.mediaExplicit, true)).toEqual({
        documents: 'strip',
        toolImages: 'redact',
        userImages: 'allow',
      });

      // When vision is unavailable, extract and redact degrade fail-closed to strip
      const configured = parseConfig(
        `${CONFIG_HEADER}[media]\ndocuments = "extract"\ntool_images = "redact"\nuser_images = "redact"\n`,
        '/data/config.toml',
      );
      expect(resolveMediaPolicy(configured.media, configured.mediaExplicit, false)).toEqual({
        documents: 'strip',
        toolImages: 'strip',
        userImages: 'strip',
      });

      // Mismatched actions rejected at config parse time
      expect(() =>
        parseConfig(`${CONFIG_HEADER}[media]\ndocuments = "redact"\n`, '/data/config.toml'),
      ).toThrow(ConfigError);
      expect(() =>
        parseConfig(`${CONFIG_HEADER}[media]\ntool_images = "extract"\n`, '/data/config.toml'),
      ).toThrow(ConfigError);
      expect(() =>
        parseConfig(`${CONFIG_HEADER}[media]\nuser_images = "extract"\n`, '/data/config.toml'),
      ).toThrow(ConfigError);
    });
  });

  describe('compiled Swift helper end-to-end (macOS)', () => {
    const hasVisionBinary = process.platform === 'darwin' && existsSync(VISION_HELPER);

    test.skipIf(!hasVisionBinary)(
      'redacts synthetic CUST-0001 from a real PNG while leaving RMSE = 0.33 readable on re-OCR, and extracts synthetic PDF text (10)',
      async () => {
        const dir = mkdtempSync(join(tmpdir(), 'amygdala-vision-e2e-'));
        try {
          const pngFile = join(dir, 'plot.png');
          execFileSync('swift', ['-', pngFile], {
            input: `
import AppKit
import Foundation
let out = CommandLine.arguments[1]
let rep = NSBitmapImageRep(
  bitmapDataPlanes: nil, pixelsWide: 600, pixelsHigh: 220,
  bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
  colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
NSColor.white.setFill()
NSRect(x: 0, y: 0, width: 600, height: 220).fill()
let attrs: [NSAttributedString.Key: Any] = [
  .font: NSFont.systemFont(ofSize: 32, weight: .regular),
  .foregroundColor: NSColor.black,
]
("Parity Plot: RMSE = 0.33" as NSString).draw(at: NSPoint(x: 30, y: 140), withAttributes: attrs)
("Outlier: CUST-0001 (high)" as NSString).draw(at: NSPoint(x: 30, y: 50), withAttributes: attrs)
NSGraphicsContext.restoreGraphicsState()
try rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: out))
`,
          });
          const pngBase64 = readFileSync(pngFile).toString('base64');
          const ops = visionOps();
          expect(ops.available()).toBe(true);

          // 1. Run real Apple Vision OCR -> black-box redact -> re-OCR redacted PNG
          const processor = createMediaProcessor({
            policy: { documents: 'extract', toolImages: 'redact', userImages: 'redact' },
            detectors: [DETECTOR],
            map: new TokenMap(KEY),
            vision: ops,
          });
          const outcome = await processor.handle({
            kind: 'image',
            mime: 'image/png',
            data: pngBase64,
            fromTool: true,
          });
          expect(outcome.kind).toBe('redact');
          if (outcome.kind !== 'redact') return;
          expect(outcome.boxes).toBeGreaterThanOrEqual(1);
          const reOcr = await ops.ocr(Buffer.from(outcome.data, 'base64'));
          const allText = reOcr.lines.map((l) => l.text).join('\n');
          expect(allText).toContain('RMSE = 0.33');
          expect(allText).not.toContain('CUST-0001');

          // 2. Run real PDFKit text extraction -> scrub on synthetic PDF
          const pdfBase64 = makeSyntheticPdf('Synthetic PDF Test: CUST-0001').toString('base64');
          const pdfOut = await processor.handle({
            kind: 'document',
            mime: 'application/pdf',
            data: pdfBase64,
            fromTool: true,
          });
          expect(pdfOut.kind).toBe('extract');
          if (pdfOut.kind !== 'extract') return;
          expect(pdfOut.text).toContain('Synthetic PDF Test: CUST_');
          expect(pdfOut.text).not.toContain('CUST-0001');
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
      20_000,
    );
  });
});

// Keep imports referenced so provider tests remain strict-lint clean
expect(agyProvider.rewriteMedia).toBeDefined();
expect(claudeProvider.rewriteMedia).toBeDefined();
