import { EventEmitter } from 'node:events';
import type http from 'node:http';
import { describe, expect, test } from 'vitest';
import { createPatternDetector } from '../../src/engine/detectors/pattern.ts';
import { TOKEN_CHARS } from '../../src/engine/placeholder.ts';
import { RequestTokenizer } from '../../src/engine/request.ts';
import { TokenMap } from '../../src/engine/token-map.ts';
import type { Forward, Outgoing, Target } from '../../src/intercept.ts';
import { agyProvider } from '../../src/providers/agy.ts';
import { claudeProvider } from '../../src/providers/claude.ts';
import {
  defaultInterceptHosts,
  providerById,
  providerForModelRequest,
  providerForVendorHost,
  PROVIDERS,
} from '../../src/providers/registry.ts';
import type { Provider } from '../../src/providers/types.ts';
import { createScrubber, type Decision } from '../../src/scrub.ts';
import { tunnelRecorder, unscannedLine } from '../../src/vendors.ts';

const KEY = new Uint8Array(32).fill(7);
const DETECTOR = createPatternDetector({
  kind: 'pattern',
  name: 'customer-id',
  prefix: 'CUST',
  pattern: 'CUST-\\d{4,}',
});

const INLINE_TOKEN = new RegExp(`[A-Z][A-Z0-9]{1,9}_[a-z2-7]{${String(TOKEN_CHARS)}}`, 'g');
const restoreTokens = (text: string, map: TokenMap): string =>
  text.replace(INLINE_TOKEN, (token) => map.original(token) ?? token);

const SYNTHETIC_PROVIDER: Provider = {
  id: 'synthetic',
  displayName: 'Synthetic CLI',
  vendorName: 'ExampleAI',
  defaultInterceptHosts: ['api.example-ai.test', 'claude.ai'],
  isVendorHost: (host) => host.toLowerCase() === 'api.example-ai.test',
  isModelRequest: (host, method, path) =>
    host === 'api.example-ai.test' && method === 'POST' && path === '/v1:stream',
  isSignedBlock: (record) => record.signed === true,
  isUntouchedKey: (record, key) =>
    key === 'thoughtSignature' ||
    (typeof record.mimeType === 'string' && typeof record.data === 'string' && key === 'data'),
  mediaKind: (record) => {
    if (typeof record.mimeType !== 'string' || typeof record.data !== 'string') return undefined;
    return record.mimeType.startsWith('image/') ? 'image' : 'document';
  },
  createStreamRestorer: (map) => ({
    push: (chunk) => restoreTokens(chunk.toString('utf8'), map),
    end: () => '',
  }),
  restoreWholeReply: (body, map) => restoreTokens(body, map),
};

function fakeRequest(method: string, url: string, body: string): http.IncomingMessage {
  const req = new EventEmitter() as http.IncomingMessage;
  req.method = method;
  req.url = url;
  req.headers = { 'content-type': 'application/json' };
  req.rawHeaders = ['content-type', 'application/json'];
  queueMicrotask(() => {
    req.emit('data', Buffer.from(body, 'utf8'));
    req.emit('end');
  });
  return req;
}

function fakeResponse() {
  let statusCode = 0;
  let chunks = '';
  const res = new EventEmitter() as http.ServerResponse;
  res.writeHead = (code: number) => {
    statusCode = code;
    return res;
  };
  res.end = ((chunk?: string | Buffer) => {
    if (chunk !== undefined) chunks += chunk.toString();
    return res;
  }) as typeof res.end;
  return { res, read: () => ({ statusCode, body: chunks }) };
}

describe('provider registry (#158 PR 1)', () => {
  test('registers claude provider by id, model request, and vendor host', () => {
    expect(PROVIDERS).toEqual([claudeProvider, agyProvider]);
    expect(providerById('claude')).toBe(claudeProvider);
    expect(providerById('unknown')).toBeUndefined();
    expect(providerForModelRequest('api.anthropic.com', 'POST', '/v1/messages')).toBe(
      claudeProvider,
    );
    expect(providerForModelRequest('api.anthropic.com', 'GET', '/v1/messages')).toBeUndefined();
    expect(providerForVendorHost('statsig.anthropic.com')).toBe(claudeProvider);
    expect(defaultInterceptHosts()).toContain('api.anthropic.com');
  });

  test('resolves a custom provider registered alongside claude without core changes', () => {
    const both = [claudeProvider, SYNTHETIC_PROVIDER];
    expect(providerById('synthetic', both)).toBe(SYNTHETIC_PROVIDER);
    expect(providerForModelRequest('api.example-ai.test', 'POST', '/v1:stream', both)).toBe(
      SYNTHETIC_PROVIDER,
    );
    expect(providerForVendorHost('API.EXAMPLE-AI.TEST', both)).toBe(SYNTHETIC_PROVIDER);
    // Deduplicates shared hosts across providers
    const hosts = defaultInterceptHosts(both);
    expect(hosts.filter((h) => h === 'claude.ai')).toHaveLength(1);
    expect(hosts).toContain('api.example-ai.test');
  });

  test('RequestTokenizer delegates signed blocks, untouched keys, and media kind to provider schema', () => {
    const map = new TokenMap(KEY);
    const tokenizer = new RequestTokenizer([DETECTOR], map, undefined, SYNTHETIC_PROVIDER);
    const out = tokenizer.tokenize({
      prompt: 'Customer CUST-0001',
      thoughtSignature: 'CUST-0001-signed-payload',
      kept: { signed: true, text: 'CUST-0001' },
      img: { mimeType: 'image/png', data: 'CUST-0001-base64' },
      pdf: { mimeType: 'application/pdf', data: 'CUST-0001-pdf' },
    });
    const body = out.body as Record<string, unknown>;
    expect(body.prompt).not.toContain('CUST-0001');
    expect(body.thoughtSignature).toBe('CUST-0001-signed-payload');
    expect((body.kept as Record<string, unknown>).text).toBe('CUST-0001');
    expect((body.img as Record<string, unknown>).data).toBe('CUST-0001-base64');
    expect((body.pdf as Record<string, unknown>).data).toBe('CUST-0001-pdf');
    expect(out.images).toBe(1);
    expect(out.documents).toBe(1);
  });

  test('createScrubber dispatches model requests and reply restoration through the provider registry', async () => {
    const decisions: Decision[] = [];
    let forwardedBody = '';
    const forward: Forward = (req, response, target: Target, outgoing?: Outgoing) => {
      expect(req.method).toBe('POST');
      expect(target.host).toBe('api.example-ai.test');
      forwardedBody = outgoing?.body?.toString('utf8') ?? '';
      // Simulate a whole JSON reply echoing back the placeholder from forwardedBody
      const reply = new EventEmitter() as http.IncomingMessage & { readonly statusCode: number };
      Object.defineProperty(reply, 'statusCode', { value: 200 });
      reply.headers = { 'content-type': 'application/json' };
      outgoing?.relay?.(reply, response);
      reply.emit('data', Buffer.from(forwardedBody, 'utf8'));
      reply.emit('end');
    };
    const handler = createScrubber({
      key: KEY,
      detectors: [DETECTOR],
      forward,
      report: (d) => decisions.push(d),
      providers: [claudeProvider, SYNTHETIC_PROVIDER],
    });
    const req = fakeRequest(
      'POST',
      '/v1:stream?alt=sse',
      JSON.stringify({ text: 'Hello CUST-0001', thoughtSignature: 'CUST-0001' }),
    );
    const { res, read } = fakeResponse();
    handler(req, res, { host: 'api.example-ai.test', port: 443 });
    await new Promise((r) => setTimeout(r, 20));
    const restoredReply = read().body;

    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.action).toBe('tokenized');
    const sent = JSON.parse(forwardedBody) as Record<string, string>;
    expect(sent.text).not.toContain('CUST-0001');
    expect(sent.thoughtSignature).toBe('CUST-0001');
    expect(JSON.parse(restoredReply)).toEqual({
      text: 'Hello CUST-0001',
      thoughtSignature: 'CUST-0001',
    });
  });

  test('tunnelRecorder formats unscanned warnings with the matching provider vendorName', () => {
    const entries: Readonly<Record<string, unknown>>[] = [];
    const lines: string[] = [];
    const now = new Date('2026-12-10T12:00:00.000Z');
    const tunnels = tunnelRecorder(
      (entry) => entries.push(entry),
      (line) => lines.push(line),
      () => now,
      [claudeProvider, SYNTHETIC_PROVIDER],
    );
    tunnels.onTunnel('api.example-ai.test', 443);
    expect(entries).toEqual([
      {
        time: now.toISOString(),
        action: 'tunneled',
        host: 'api.example-ai.test',
        port: 443,
        unscannedVendor: true,
      },
    ]);
    expect(lines).toEqual([
      `${now.toISOString()} ${unscannedLine('api.example-ai.test', 'ExampleAI')}`,
    ]);
    expect(unscannedLine('aicode.googleapis.com', 'Google')).toContain('is a Google host');
    expect(unscannedLine('api.anthropic.com', 'Anthropic')).toContain('is an Anthropic host');
  });
});
