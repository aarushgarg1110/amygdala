import { EventEmitter } from 'node:events';
import type http from 'node:http';
import { describe, expect, test } from 'vitest';
import { createPatternDetector } from '../../src/engine/detectors/pattern.ts';
import { RequestTokenizer } from '../../src/engine/request.ts';
import { TokenMap } from '../../src/engine/token-map.ts';
import { tokenizeText } from '../../src/engine/tokenize.ts';
import type { Forward, Outgoing, Target } from '../../src/intercept.ts';
import { AGY_INTERCEPT_HOSTS, agyProvider } from '../../src/providers/agy.ts';
import { createScrubber, type Decision } from '../../src/scrub.ts';
import { tunnelRecorder, unscannedLine } from '../../src/vendors.ts';

const KEY = new Uint8Array(32).fill(11);
const DETECTOR = createPatternDetector({
  kind: 'pattern',
  name: 'customer-id',
  prefix: 'CUST',
  pattern: 'CUST-\\d{4,}',
});

const sse = (payload: unknown): Buffer =>
  Buffer.from(`data: ${JSON.stringify(payload)}\n\n`, 'utf8');
const wrap = (parts: unknown[], extra: Record<string, unknown> = {}) => ({
  response: { candidates: [{ content: { role: 'model', parts }, index: 0, ...extra }] },
});
const firstParts = (payload: ReturnType<typeof wrap>): unknown[] =>
  payload.response.candidates[0]?.content.parts ?? [];

function tokenFor(value: string): { readonly map: TokenMap; readonly token: string } {
  const map = new TokenMap(KEY);
  const { text } = tokenizeText(value, [DETECTOR], map);
  return { map, token: text };
}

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

describe('agy provider (#158 PR 2)', () => {
  test('matches CloudCode streamGenerateContent and generateContent POST requests only', () => {
    expect(
      agyProvider.isModelRequest(
        'daily-cloudcode-pa.googleapis.com',
        'POST',
        '/v1internal:streamGenerateContent',
      ),
    ).toBe(true);
    expect(
      agyProvider.isModelRequest(
        'CLOUDCODE-PA.GOOGLEAPIS.COM',
        'POST',
        '/v1internal:generateContent',
      ),
    ).toBe(true);
    expect(
      agyProvider.isModelRequest(
        'daily-cloudcode-pa.googleapis.com',
        'POST',
        '/v1internal:loadCodeAssist',
      ),
    ).toBe(false);
    expect(
      agyProvider.isModelRequest(
        'daily-cloudcode-pa.googleapis.com',
        'GET',
        '/v1internal:streamGenerateContent',
      ),
    ).toBe(false);
    expect(
      agyProvider.isModelRequest('aicode.googleapis.com', 'POST', '/v1internal:generateContent'),
    ).toBe(false);
    expect(agyProvider.defaultInterceptHosts).toEqual(AGY_INTERCEPT_HOSTS);
  });

  test('flags unscanned Google AI/telemetry hosts while letting OAuth/static hosts tunnel', () => {
    const entries: Readonly<Record<string, unknown>>[] = [];
    const lines: string[] = [];
    const now = new Date('2026-12-10T12:00:00.000Z');
    const tunnels = tunnelRecorder(
      (entry) => entries.push(entry),
      (line) => lines.push(line),
      () => now,
    );
    for (const host of [
      'autopush-cloudcode-pa.sandbox.googleapis.com',
      'aicode.googleapis.com',
      'generativelanguage.googleapis.com',
      'us-central1-aiplatform.googleapis.com',
      'play.googleapis.com',
      'safebrowsing.googleapis.com',
      'antigravity-cli-auto-updater-974169037036.us-central1.run.app',
    ]) {
      expect(agyProvider.isVendorHost(host)).toBe(true);
    }
    for (const host of [
      'www.googleapis.com',
      'storage.googleapis.com',
      'oauth2.googleapis.com',
      'lh3.googleusercontent.com',
      'cloudcode-pa.googleapis.com.evil.org',
      'notaiplatform.googleapis.com',
    ]) {
      expect(agyProvider.isVendorHost(host)).toBe(false);
    }
    tunnels.onTunnel('autopush-cloudcode-pa.sandbox.googleapis.com', 443);
    tunnels.onTunnel('www.googleapis.com', 443);
    expect(entries[0]?.unscannedVendor).toBe(true);
    expect(entries[1]?.unscannedVendor).toBeUndefined();
    expect(lines).toEqual([
      `${now.toISOString()} ${unscannedLine('autopush-cloudcode-pa.sandbox.googleapis.com', 'Google')}`,
    ]);
  });

  test('preserves thoughtSignature and inlineData binary payloads while counting media', () => {
    const map = new TokenMap(KEY);
    const tokenizer = new RequestTokenizer([DETECTOR], map, undefined, agyProvider);
    const out = tokenizer.tokenize({
      request: {
        contents: [
          {
            role: 'model',
            parts: [
              {
                text: 'Checking CUST-0001',
                thoughtSignature: 'CUST-0001-sig',
                functionCall: { name: 'read_file', args: { Path: '/tmp/CUST-0001.txt' } },
              },
              { inlineData: { mimeType: 'image/png', data: 'CUST-0001-png-base64' } },
              { inline_data: { mime_type: 'application/pdf', data: 'CUST-0001-pdf-base64' } },
              { data: 'CUST-0001-plain-json' },
            ],
          },
        ],
      },
    });
    const parts = (out.body as { request: { contents: [{ parts: Record<string, unknown>[] }] } })
      .request.contents[0].parts;
    expect(parts[0]?.text).not.toContain('CUST-0001');
    expect(parts[0]?.thoughtSignature).toBe('CUST-0001-sig');
    expect(JSON.stringify(parts[0]?.functionCall)).not.toContain('CUST-0001');
    expect((parts[1]?.inlineData as Record<string, string>).data).toBe('CUST-0001-png-base64');
    expect((parts[2]?.inline_data as Record<string, string>).data).toBe('CUST-0001-pdf-base64');
    expect(parts[3]?.data).not.toContain('CUST-0001');
    expect(out.images).toBe(1);
    expect(out.documents).toBe(1);
  });

  test('injects sessionNote into request.systemInstruction for agent turns only', () => {
    const inject = agyProvider.injectNote;
    expect(inject).toBeDefined();
    if (inject === undefined) return;
    const note = 'amygdala-note';
    const base = {
      requestType: 'agent',
      request: { systemInstruction: { parts: [{ text: 'sys' }] } },
    };
    const appended = inject(base, note) as {
      request: { systemInstruction: { parts: { text: string }[] } };
    };
    expect(appended.request.systemInstruction.parts).toEqual([{ text: 'sys' }, { text: note }]);
    // Idempotent when already present
    expect(inject(appended, note)).toBe(appended);
    // Creates systemInstruction when omitted
    const created = inject({ request: { contents: [] } }, note) as {
      request: { systemInstruction: { parts: { text: string }[] } };
    };
    expect(created.request.systemInstruction.parts).toEqual([{ text: note }]);
    // Skips checkpoint, web_search, and malformed shapes
    const checkpoint = { requestType: 'checkpoint', request: { contents: [] } };
    expect(inject(checkpoint, note)).toBe(checkpoint);
    const search = { requestType: 'web_search', request: { contents: [] } };
    expect(inject(search, note)).toBe(search);
    const badSi = { request: { systemInstruction: 'not-an-object' } };
    expect(inject(badSi, note)).toBe(badSi);
    expect(inject('plain', note)).toBe('plain');
  });

  test('restores Gemini SSE text chunks including placeholders split across events', () => {
    const { map, token } = tokenFor('CUST-0001');
    const half = Math.floor(token.length / 2);
    const restorer = agyProvider.createStreamRestorer(map);
    const out =
      restorer.push(sse(wrap([{ text: `Found ${token.slice(0, half)}` }]))) +
      restorer.push(sse(wrap([{ text: `${token.slice(half)} ok` }]))) +
      restorer.end();
    const texts = out
      .trim()
      .split('\n\n')
      .map((ev) => JSON.parse(ev.replace(/^data: /, '')) as ReturnType<typeof wrap>)
      .flatMap((j) => firstParts(j).map((p) => (p as { text: string }).text));
    expect(texts.join('')).toBe('Found CUST-0001 ok');
  });

  test('flushes held text before functionCall, on finishReason, and on stream end', () => {
    const { map, token } = tokenFor('CUST-0001');
    // 1. Flush before functionCall + custom event name preserved
    const r1 = agyProvider.createStreamRestorer(map);
    const beforeFc =
      r1.push(
        Buffer.from(`event: chunk\ndata: ${JSON.stringify(wrap([{ text: 'See CU' }]))}\n\n`),
      ) +
      r1.push(sse(wrap([{ functionCall: { name: 'read_file', args: { Path: token } } }]))) +
      r1.end();
    expect(beforeFc).toContain('event: chunk\n');
    expect(beforeFc).toContain('"text":"CU"');
    expect(beforeFc).toContain('"Path":"CUST-0001"');

    // 2. Flush on finishReason without content.parts AND with trailing held text after non-text part
    const r2 = agyProvider.createStreamRestorer(map);
    const onFinishEmpty =
      r2.push(sse(wrap([{ text: 'Hi CU' }]))) +
      r2.push(sse({ response: { candidates: [{ index: 0, finishReason: 'STOP' }] } })) +
      r2.end();
    expect(onFinishEmpty).toContain('"text":"CU"');

    const r3 = agyProvider.createStreamRestorer(map);
    const onFinishAfterPart =
      r3.push(sse(wrap([{ text: 'Hi CU' }]))) +
      r3.push(sse(wrap([{ thought: true, text: token }], { finishReason: 'STOP' }))) +
      r3.end();
    expect(onFinishAfterPart).toContain('"text":"CU"');
    expect(onFinishAfterPart).toContain(`"text":"${token}"`);

    // 3. Flush on stream end when no finishReason arrived + pass-through non-JSON/unchanged events
    const r4 = agyProvider.createStreamRestorer(map);
    const rawNoChange = `data: ${JSON.stringify(wrap([{ text: 'plain' }, 'raw-item', { other: 1 }]))}\n\n`;
    const onEnd =
      r4.push(Buffer.from('data: not-json\n\n')) +
      r4.push(sse({ response: { candidates: ['bad-candidate', { finishReason: 'STOP' }] } })) +
      r4.push(Buffer.from(rawNoChange)) +
      r4.push(sse({ candidates: [{ content: { parts: [{ text: 'Tail CU' }] } }] })) +
      r4.end();
    expect(onEnd).toContain('data: not-json\n\n');
    expect(onEnd).toContain(rawNoChange);
    expect(onEnd).toContain('"text":"CU"');
  });

  test('leaves thought parts untouched in SSE and whole JSON replies', () => {
    const { map, token } = tokenFor('CUST-0001');
    const thought = wrap([{ thought: true, text: `Thinking ${token}`, thoughtSignature: 'sig' }]);
    const r = agyProvider.createStreamRestorer(map);
    const sseRaw = `data: ${JSON.stringify(thought)}\n\n`;
    expect(r.push(Buffer.from(sseRaw)) + r.end()).toBe(sseRaw);
    const wholeRaw = JSON.stringify(thought);
    expect(agyProvider.restoreWholeReply(wholeRaw, map)).toBe(wholeRaw);
  });

  test('restores functionCall.args for trusted local tools and leaves untrusted tools masked', () => {
    const { map, token } = tokenFor('CUST-0001');
    const payload = wrap([
      { functionCall: { name: 'read_file', args: { Path: `/tmp/${token}.csv` } } },
      { functionCall: { name: 'search_web', args: { query: token } } },
      { functionCall: { name: 'unknown_tool', args: { q: token } } },
      { functionCall: { name: 'read_file', args: { Path: '/tmp/clean.csv' } } },
      { functionCall: { name: 'read_file' } },
    ]);
    const out = JSON.parse(
      agyProvider.restoreWholeReply(JSON.stringify(payload), map),
    ) as ReturnType<typeof wrap>;
    const calls = firstParts(out).map(
      (p) => (p as { functionCall: { args?: Record<string, string> } }).functionCall,
    );
    expect(calls[0]?.args?.Path).toBe('/tmp/CUST-0001.csv');
    expect(calls[1]?.args?.query).toBe(token);
    expect(calls[2]?.args?.q).toBe(token);
    expect(calls[3]?.args?.Path).toBe('/tmp/clean.csv');
    expect(calls[4]?.args).toBeUndefined();
  });

  test('restores call_mcp_tool Arguments only when ServerName is in trustedMcpServers', () => {
    const { map, token } = tokenFor('CUST-0001');
    const payload = wrap([
      {
        functionCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: 'aarush-ops_aarush-ops',
            ToolName: 'db_query',
            Arguments: { id: token },
          },
        },
      },
      {
        functionCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'notion', ToolName: 'notion-search', Arguments: { query: token } },
        },
      },
      {
        functionCall: {
          name: 'call_mcp_tool',
          args: { ToolName: 'missing_server', Arguments: { id: token } },
        },
      },
      {
        functionCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: 'aarush-ops_aarush-ops',
            ToolName: 'db_query',
            Arguments: { id: 'plain' },
          },
        },
      },
    ]);
    const trust = { trustedMcpServers: ['aarush-ops_aarush-ops'] };
    const out = JSON.parse(
      agyProvider.restoreWholeReply(JSON.stringify(payload), map, trust),
    ) as ReturnType<typeof wrap>;
    const args = firstParts(out).map(
      (p) =>
        (p as { functionCall: { args: { Arguments: Record<string, string> } } }).functionCall.args,
    );
    expect(args[0]?.Arguments.id).toBe('CUST-0001');
    expect(args[1]?.Arguments.query).toBe(token);
    expect(args[2]?.Arguments.id).toBe(token);
    expect(args[3]?.Arguments.id).toBe('plain');
  });

  test('restores whole JSON generateContent replies with the same rules as SSE', () => {
    const { map, token } = tokenFor('CUST-0001');
    const unwrapped = {
      candidates: [
        { content: { parts: [{ text: `Answer ${token}` }, 'raw', { other: 1 }] } },
        'not-an-object',
      ],
    };
    const restored = JSON.parse(agyProvider.restoreWholeReply(JSON.stringify(unwrapped), map)) as {
      candidates: [{ content: { parts: [{ text: string }, string, { other: number }] } }, string];
    };
    expect(restored.candidates[0].content.parts[0].text).toBe('Answer CUST-0001');
    // Unchanged / non-JSON / missing candidates return input byte-for-byte
    expect(agyProvider.restoreWholeReply('not-json', map)).toBe('not-json');
    expect(agyProvider.restoreWholeReply('{"ok":true}', map)).toBe('{"ok":true}');
    const unchanged = JSON.stringify(wrap([{ text: 'no tokens here' }]));
    expect(agyProvider.restoreWholeReply(unchanged, map)).toBe(unchanged);
  });

  test('blocks compressed/binary play.googleapis.com/log telemetry fail-closed and injects note via scrubber', async () => {
    const decisions: Decision[] = [];
    let sentBody = '';
    const forward: Forward = (req, response, target: Target, outgoing?: Outgoing) => {
      expect(req.method).toBe('POST');
      expect(target.host).toBe('daily-cloudcode-pa.googleapis.com');
      sentBody = outgoing?.body?.toString('utf8') ?? '';
      response.writeHead(200).end('ok');
    };
    const handler = createScrubber({
      key: KEY,
      detectors: [DETECTOR],
      forward,
      report: (d) => decisions.push(d),
      sessionNote: 'amygdala-session-note',
    });

    // 1. Compressed Clearcut protobuf telemetry to play.googleapis.com -> 400 blocked fail-closed
    const playReq = fakeReq('POST', '/log', Buffer.from([0x1f, 0x8b, 0x08, 0x00]), {
      'content-encoding': 'gzip',
      'content-type': 'application/x-protobuf',
    });
    const playRes = fakeRes();
    handler(playReq, playRes.res, { host: 'play.googleapis.com', port: 443 });

    // 2. Clean agent turn to CloudCode -> forwarded with sessionNote injected
    const agyReq = fakeReq(
      'POST',
      '/v1internal:streamGenerateContent?alt=sse',
      Buffer.from(
        JSON.stringify({
          requestType: 'agent',
          request: { systemInstruction: { parts: [{ text: 'sys' }] }, contents: [] },
        }),
      ),
    );
    const agyRes = fakeRes();
    handler(agyReq, agyRes.res, { host: 'daily-cloudcode-pa.googleapis.com', port: 443 });

    await new Promise((r) => setTimeout(r, 20));
    expect(playRes.read().statusCode).toBe(400);
    expect(decisions[0]?.action).toBe('blocked');
    expect(decisions[1]?.action).toBe('forwarded');
    expect(sentBody).toContain('amygdala-session-note');
  });
});
