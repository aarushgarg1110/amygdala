import { EventEmitter } from 'node:events';
import type http from 'node:http';
import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, expect, test } from 'vitest';
import { ConfigError, parseConfig } from '../src/config.ts';
import { createPatternDetector } from '../src/engine/detectors/pattern.ts';
import { TokenMap } from '../src/engine/token-map.ts';
import type { Forward, Outgoing, Target } from '../src/intercept.ts';
import { createMediaProcessor, DEFAULT_MEDIA_POLICY, type MediaPolicy } from '../src/media.ts';
import { agyProvider } from '../src/providers/agy.ts';
import { claudeProvider } from '../src/providers/claude.ts';
import { createScrubber, type Decision } from '../src/scrub.ts';
import { logLine } from '../src/serve.ts';

const KEY = new Uint8Array(32).fill(19);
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
  const res = new EventEmitter() as http.ServerResponse;
  res.writeHead = (code: number) => {
    statusCode = code;
    return res;
  };
  res.end = ((chunk?: string | Buffer) => {
    if (chunk !== undefined) body += chunk.toString();
    return res;
  }) as typeof res.end;
  return { res, read: () => ({ statusCode, body }) };
}

function scrubOnce(options: {
  readonly host: string;
  readonly path: string;
  readonly body: unknown;
  readonly gzip?: boolean;
  readonly media?: MediaPolicy;
}): Promise<{ readonly decision: Decision; readonly sentRaw: Buffer }> {
  return new Promise((resolve, reject) => {
    let decision: Decision | undefined;
    const forward: Forward = (req, response, target: Target, outgoing?: Outgoing) => {
      expect(req.method).toBe('POST');
      expect(target.host).toBe(options.host);
      response.writeHead(200).end('ok');
      if (decision === undefined) {
        reject(new Error('decision not reported before forward'));
        return;
      }
      resolve({ decision, sentRaw: outgoing?.body ?? Buffer.alloc(0) });
    };
    const handler = createScrubber({
      key: KEY,
      detectors: [DETECTOR],
      forward,
      report: (d) => {
        decision = d;
      },
      ...(options.media === undefined ? {} : { media: options.media }),
    });
    const plain = Buffer.from(JSON.stringify(options.body), 'utf8');
    const payload = options.gzip === true ? gzipSync(plain) : plain;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(options.gzip === true ? { 'content-encoding': 'gzip' } : {}),
    };
    const req = fakeReq('POST', options.path, payload, headers);
    const { res } = fakeRes();
    handler(req, res, { host: options.host, port: 443 });
  });
}

// Phase 1 media protection spec table (documents & tool images stripped fail-closed by default).
describe('media protection phase 1', () => {
  describe('agy provider media rewriting', () => {
    const rewriteAgy = async (body: unknown, policy: MediaPolicy = DEFAULT_MEDIA_POLICY) => {
      if (agyProvider.rewriteMedia === undefined) throw new Error('missing agy rewriteMedia');
      const processor = createMediaProcessor({
        policy,
        detectors: [DETECTOR],
        map: new TokenMap(KEY),
      });
      const outBody = await agyProvider.rewriteMedia(body, processor.handle);
      return { body: outBody, stripped: processor.summary().stripped };
    };

    test('strips application/pdf from functionResponse.parts, drops empty parts, resolves $ref, and appends notice to response (1)', async () => {
      // 1a. With $ref + displayName + non-ref second part + empty output string + non-output object + string response
      const payload = {
        request: {
          contents: [
            {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    name: 'read_file',
                    response: {
                      output: 'Showing binary file of type application/pdf',
                      attached: [{ $ref: 'part_0' }, 'keep'],
                    },
                    parts: [
                      {
                        inlineData: {
                          mimeType: 'application/pdf',
                          data: 'JVBERi0xLjQ=',
                          displayName: 'part_0',
                        },
                      },
                    ],
                  },
                },
              ],
            },
            {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    name: 'read_file',
                    response: { output: 'Showing binary file of type application/pdf' },
                    parts: [{ inlineData: { mimeType: 'application/pdf', data: 'JVBERi0xLjQ=' } }],
                  },
                },
              ],
            },
          ],
        },
      };

      const out = await rewriteAgy(payload);
      expect(out.stripped).toEqual({ images: 0, documents: 2 });
      const contents = (
        out.body as {
          request: {
            contents: {
              parts: { functionResponse: Record<string, unknown> }[];
            }[];
          };
        }
      ).request.contents;
      const fr0 = contents[0]?.parts[0]?.functionResponse;
      expect(fr0?.parts).toBeUndefined();
      expect((fr0?.response as { attached: unknown[] }).attached).toEqual([
        '[application/pdf stripped by amygdala — extract text locally so amygdala can scan it]',
        'keep',
      ]);
      expect((fr0?.response as { output: string }).output).toBe(
        'Showing binary file of type application/pdf',
      );

      const fr1 = contents[1]?.parts[0]?.functionResponse;
      expect(fr1?.parts).toBeUndefined();
      expect((fr1?.response as { output: string }).output).toBe(
        'Showing binary file of type application/pdf\n[application/pdf stripped by amygdala — extract text locally so amygdala can scan it]',
      );
    });

    test('strips image/* from functionResponse.parts (camelCase and snake_case) and appends tool-image notice (2)', async () => {
      const payload = {
        contents: [
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: 'read_file',
                  response: { status: 'ok' },
                  parts: [
                    { inlineData: { mimeType: 'image/png', data: 'iVBORw0K' } },
                    {
                      inline_data: {
                        mime_type: 'image/jpeg',
                        data: '/9j/4AAQ',
                        display_name: 'img1',
                      },
                    },
                    { fileData: { mimeType: 'text/plain', fileUri: 'gs://keep/me' } },
                  ],
                },
              },
              {
                functionResponse: {
                  name: 'read_file',
                  response: 'plain-response',
                  parts: [{ inlineData: { mimeType: 'image/webp', data: 'UklGRg==' } }],
                },
              },
              {
                functionResponse: {
                  name: 'read_file',
                  response: '',
                  parts: [{ inlineData: { mimeType: 'image/png', data: 'iVBORw0K' } }],
                },
              },
              {
                functionResponse: {
                  name: 'read_file',
                  response: { output: '' },
                  parts: [{ inlineData: { mimeType: 'image/png', data: 'iVBORw0K' } }],
                },
              },
              {
                functionResponse: {
                  name: 'read_file',
                  parts: [{ inlineData: { mimeType: 'image/png', data: 'iVBORw0K' } }],
                },
              },
            ],
          },
        ],
      };

      const out = await rewriteAgy(payload);
      expect(out.stripped).toEqual({ images: 6, documents: 0 });
      const parts = (
        out.body as { contents: [{ parts: { functionResponse: Record<string, unknown> }[] }] }
      ).contents[0].parts;
      expect(parts[0]?.functionResponse.parts).toEqual([
        { fileData: { mimeType: 'text/plain', fileUri: 'gs://keep/me' } },
      ]);
      expect((parts[0]?.functionResponse.response as { amygdala_note: string }).amygdala_note).toBe(
        '[image/png stripped by amygdala — tool-read images are stripped by default]\n[image/jpeg stripped by amygdala — tool-read images are stripped by default]',
      );
      expect(parts[1]?.functionResponse.response).toBe(
        'plain-response\n[image/webp stripped by amygdala — tool-read images are stripped by default]',
      );
      expect(parts[2]?.functionResponse.response).toBe(
        '[image/png stripped by amygdala — tool-read images are stripped by default]',
      );
      expect(parts[3]?.functionResponse.response).toEqual({
        output: '[image/png stripped by amygdala — tool-read images are stripped by default]',
      });
      expect(parts[4]?.functionResponse.response).toEqual({
        output: '[image/png stripped by amygdala — tool-read images are stripped by default]',
      });
    });

    test('strips sibling inlineData images in a contents turn carrying a functionResponse (3)', async () => {
      const payload = {
        request: {
          contents: [
            {
              role: 'user',
              parts: [
                { functionResponse: { name: 'read_file', response: { output: 'ok' } } },
                { inlineData: { mimeType: 'image/png', data: 'iVBORw0K' } },
                'raw-string-part',
              ],
            },
          ],
        },
      };

      const out = await rewriteAgy(payload);
      expect(out.stripped).toEqual({ images: 1, documents: 0 });
      const parts = (out.body as { request: { contents: [{ parts: unknown[] }] } }).request
        .contents[0].parts;
      expect(parts[1]).toEqual({
        text: '[image/png stripped by amygdala — tool-read images are stripped by default]',
      });
      expect(parts[2]).toBe('raw-string-part');
    });

    test('strips top-level user inlineData documents (PDF, audio, video, unknown non-image MIME) into text parts (4)', async () => {
      const payload = {
        request: {
          contents: [
            {
              role: 'user',
              parts: [
                { inlineData: { mimeType: 'application/pdf', data: 'JVBERi0=' } },
                { inline_data: { mime_type: 'audio/mp3', data: 'SUQz' } },
                { mimeType: 'video/mp4', data: 'AAAA' },
                { inlineData: { mimeType: '', data: 'AAAA' } },
              ],
            },
          ],
        },
      };

      const out = await rewriteAgy(payload);
      expect(out.stripped).toEqual({ images: 0, documents: 4 });
      const parts = (out.body as { request: { contents: [{ parts: unknown[] }] } }).request
        .contents[0].parts;
      expect(parts).toEqual([
        {
          text: '[application/pdf stripped by amygdala — extract text locally so amygdala can scan it]',
        },
        {
          text: '[audio/mp3 stripped by amygdala — extract text locally so amygdala can scan it]',
        },
        {
          text: '[video/mp4 stripped by amygdala — extract text locally so amygdala can scan it]',
        },
        {
          text: '[document stripped by amygdala — extract text locally so amygdala can scan it]',
        },
      ]);
    });

    test('keeps top-level user inlineData images by default and strips them when userImages is strip (5)', async () => {
      const payload = {
        request: {
          contents: [
            'non-record-content',
            {
              role: 'user',
              parts: [
                { text: 'Check this screenshot' },
                { inlineData: { mimeType: 'image/png', data: 'iVBORw0K' } },
              ],
            },
          ],
        },
      };

      const kept = await rewriteAgy(payload);
      expect(kept.body).toBe(payload);
      expect(kept.stripped).toEqual({ images: 0, documents: 0 });

      const stripped = await rewriteAgy(payload, { ...DEFAULT_MEDIA_POLICY, userImages: 'strip' });
      expect(stripped.stripped).toEqual({ images: 1, documents: 0 });
      const parts = (stripped.body as { request: { contents: [string, { parts: unknown[] }] } })
        .request.contents[1].parts;
      expect(parts[1]).toEqual({ text: '[image/png stripped by amygdala]' });

      // Non-record / missing contents return input unchanged
      expect((await rewriteAgy('plain')).body).toBe('plain');
      expect((await rewriteAgy({ request: {} })).stripped).toEqual({ images: 0, documents: 0 });
    });
  });

  describe('claude provider media rewriting', () => {
    const rewriteClaude = async (body: unknown, policy: MediaPolicy = DEFAULT_MEDIA_POLICY) => {
      if (claudeProvider.rewriteMedia === undefined) throw new Error('missing claude rewriteMedia');
      const processor = createMediaProcessor({
        policy,
        detectors: [DETECTOR],
        map: new TokenMap(KEY),
      });
      const outBody = await claudeProvider.rewriteMedia(body, processor.handle);
      return { body: outBody, stripped: processor.summary().stripped };
    };

    test('strips user-message base64 document blocks into text notices (6)', async () => {
      const payload = {
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Read this PDF' },
              {
                type: 'document',
                source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' },
              },
            ],
          },
        ],
      };

      const out = await rewriteClaude(payload);
      expect(out.stripped).toEqual({ images: 0, documents: 1 });
      const content = (out.body as { messages: [{ content: unknown[] }] }).messages[0].content;
      expect(content).toEqual([
        { type: 'text', text: 'Read this PDF' },
        {
          type: 'text',
          text: '[application/pdf stripped by amygdala — extract text locally so amygdala can scan it]',
        },
      ]);
    });

    test('strips image and document blocks inside tool_result while preserving sibling tokenized text blocks (7)', async () => {
      const payload = {
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_1',
                content: [
                  { type: 'text', text: 'CUST_abc123456789' },
                  {
                    type: 'image',
                    source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0K' },
                  },
                  {
                    type: 'document',
                    source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' },
                  },
                ],
              },
              {
                type: 'tool_result',
                tool_use_id: 'toolu_2',
                content: [{ type: 'text', text: 'plain-only' }],
              },
            ],
          },
        ],
      };

      const out = await rewriteClaude(payload);
      expect(out.stripped).toEqual({ images: 1, documents: 1 });
      const blocks = (out.body as { messages: [{ content: { content: unknown[] }[] }] }).messages[0]
        .content;
      expect(blocks[0]?.content).toEqual([
        { type: 'text', text: 'CUST_abc123456789' },
        {
          type: 'text',
          text: '[image/png stripped by amygdala — tool-read images are stripped by default]',
        },
        {
          type: 'text',
          text: '[application/pdf stripped by amygdala — extract text locally so amygdala can scan it]',
        },
      ]);
      expect(blocks[1]).toBe(payload.messages[0]?.content[1]);
    });

    test('keeps top-level user image blocks by default and strips them when userImages is strip (8)', async () => {
      const payload = {
        messages: [
          'non-record-message',
          { role: 'user', content: 'string-content' },
          {
            role: 'user',
            content: [
              'non-record-block',
              {
                type: 'image',
                source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0K' },
              },
            ],
          },
        ],
      };

      const kept = await rewriteClaude(payload);
      expect(kept.body).toBe(payload);
      expect(kept.stripped).toEqual({ images: 0, documents: 0 });

      const stripped = await rewriteClaude(payload, {
        ...DEFAULT_MEDIA_POLICY,
        userImages: 'strip',
      });
      expect(stripped.stripped).toEqual({ images: 1, documents: 0 });
      const content = (stripped.body as { messages: [string, unknown, { content: unknown[] }] })
        .messages[2].content;
      expect(content[1]).toEqual({ type: 'text', text: '[image/png stripped by amygdala]' });

      // Non-record / missing messages return input unchanged
      expect((await rewriteClaude('plain')).body).toBe('plain');
    });

    test('strips malformed unwrapped base64 blocks without media_type fail-closed as documents (12)', async () => {
      const payload = {
        messages: [
          {
            role: 'user',
            content: [{ type: 'base64', data: 'AAAA' }],
          },
        ],
      };

      const out = await rewriteClaude(payload);
      expect(out.stripped).toEqual({ images: 0, documents: 1 });
      const content = (out.body as { messages: [{ content: unknown[] }] }).messages[0].content;
      expect(content).toEqual([
        {
          type: 'text',
          text: '[document stripped by amygdala — extract text locally so amygdala can scan it]',
        },
      ]);
    });
  });

  describe('scrubber, audit, and config integration', () => {
    test('serializes rewritten body (and re-gzips gzipped requests) when media is stripped even with zero text detector hits (9)', async () => {
      const agyBody = {
        request: {
          contents: [
            {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    name: 'read_file',
                    response: { output: 'Showing binary file of type application/pdf' },
                    parts: [{ inlineData: { mimeType: 'application/pdf', data: 'JVBERi0xLjQ=' } }],
                  },
                },
              ],
            },
          ],
        },
      };

      const plain = await scrubOnce({
        host: 'daily-cloudcode-pa.googleapis.com',
        path: '/v1internal:streamGenerateContent?alt=sse',
        body: agyBody,
      });
      expect(plain.decision).toMatchObject({
        action: 'tokenized',
        hits: {},
        images: 0,
        documents: 1,
        stripped: { images: 0, documents: 1 },
      });
      const sentPlain = plain.sentRaw.toString('utf8');
      expect(sentPlain).not.toContain('JVBERi0xLjQ=');
      expect(sentPlain).toContain('application/pdf stripped by amygdala');

      // Gzipped request with zero text detector hits must still be rewritten and re-gzipped
      const zipped = await scrubOnce({
        host: 'daily-cloudcode-pa.googleapis.com',
        path: '/v1internal:streamGenerateContent?alt=sse',
        body: agyBody,
        gzip: true,
      });
      const inflated = gunzipSync(zipped.sentRaw).toString('utf8');
      expect(inflated).not.toContain('JVBERi0xLjQ=');
      expect(inflated).toContain('application/pdf stripped by amygdala');

      // logLine formats stripped counts cleanly
      const line = logLine(
        { ...plain.decision, stripped: { images: 2, documents: 1 } },
        new Date('2026-12-16T00:00:00.000Z'),
      );
      expect(line).toContain('stripped_images=2 stripped_documents=1');
    });

    test('forwards binary payloads untouched when documents and tool_images are explicitly allowed (10)', async () => {
      const allowAll: MediaPolicy = {
        documents: 'allow',
        toolImages: 'allow',
        userImages: 'allow',
      };
      const claudeBody = {
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_1',
                content: [
                  {
                    type: 'image',
                    source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0K' },
                  },
                  {
                    type: 'document',
                    source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' },
                  },
                ],
              },
            ],
          },
        ],
      };

      const res = await scrubOnce({
        host: 'api.anthropic.com',
        path: '/v1/messages',
        body: claudeBody,
        media: allowAll,
      });
      expect(res.decision.action).toBe('forwarded');
      expect(res.decision.images).toBe(1);
      expect(res.decision.documents).toBe(1);
      expect(res.decision.stripped).toBeUndefined();
      expect(res.sentRaw.toString('utf8')).toContain('JVBERi0=');
      expect(res.sentRaw.toString('utf8')).toContain('iVBORw0K');
    });

    test('parses [media] config table with safe defaults and refuses unknown keys or invalid choices (11)', () => {
      const defaults = parseConfig(CONFIG_HEADER, '/data/config.toml');
      expect(defaults.media).toEqual({
        documents: 'strip',
        toolImages: 'strip',
        userImages: 'allow',
      });

      const emptyTable = parseConfig(`${CONFIG_HEADER}[media]\n`, '/data/config.toml');
      expect(emptyTable.media).toEqual(DEFAULT_MEDIA_POLICY);

      const custom = parseConfig(
        `${CONFIG_HEADER}[media]\ndocuments = "allow"\ntool_images = "allow"\nuser_images = "strip"\n`,
        '/data/config.toml',
      );
      expect(custom.media).toEqual({
        documents: 'allow',
        toolImages: 'allow',
        userImages: 'strip',
      });

      expect(() =>
        parseConfig(`${CONFIG_HEADER}[media]\ndocuments = "maybe"\n`, '/data/config.toml'),
      ).toThrow(ConfigError);
      expect(() =>
        parseConfig(`${CONFIG_HEADER}[media]\ndocuments = "maybe"\n`, '/data/config.toml'),
      ).toThrow(
        /media\.documents: must be "strip", "extract" or "allow"|media\.documents: must be "strip" or "extract" or "allow"/,
      );

      expect(() =>
        parseConfig(`${CONFIG_HEADER}[media]\nunknown = "strip"\n`, '/data/config.toml'),
      ).toThrow(/media\.unknown: unknown key/);
    });
  });
});
