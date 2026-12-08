// #84: a client that hangs up before its reply must never take the proxy down. Rows are #84's.
import http from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { afterEach, describe, expect, test } from 'vitest';
import { createScrubber } from '../src/scrub.ts';
import {
  call,
  CLEANUP,
  cleanup,
  DETECTORS,
  HOST,
  ID,
  KEY,
  localForwarder,
  modelRequest,
  proxyWith,
  secureThrough,
  upstream,
} from './harness.ts';

afterEach(cleanup);

// Long enough for the proxy to see the client's socket close before the upstream answers.
const SETTLE_MS = 100;
const CUT_OFF_WITHIN_MS = 2_000;

/** Exceptions nothing caught while a test ran: the ones that would end the real proxy. */
function uncaught() {
  const seen: string[] = [];
  const listen = (error: Error) => seen.push(error.message);
  process.on('uncaughtException', listen);
  CLEANUP.push(() => process.off('uncaughtException', listen));
  return seen;
}

/** An upstream that answers each request only once `release` is called. */
async function heldUpstream(answer: (response: http.ServerResponse) => void) {
  const held: (() => void)[] = [];
  const up = await upstream((request, response) => {
    held.push(() => {
      answer(response);
    });
  });
  const release = async () => {
    while (held.length === 0) await wait(10);
    for (const answer of held.splice(0)) answer();
  };
  return { up, release };
}

/** A request through the proxy whose client hangs up once the upstream has it, before any reply. */
async function hangUp(port: number, path: string, body: Buffer, release: () => Promise<void>) {
  const secure = await secureThrough(port);
  const request = http.request({
    method: 'POST',
    path,
    headers: { host: HOST, 'content-type': 'application/json' },
    createConnection: () => secure,
  });
  request.on('error', () => undefined);
  request.end(body);
  await wait(SETTLE_MS);
  secure.destroy();
  await wait(SETTLE_MS);
  await release();
  await wait(SETTLE_MS);
}

const scrubbing = (upstreamPort: number) =>
  proxyWith(
    createScrubber({
      key: KEY,
      detectors: DETECTORS,
      forward: localForwarder(upstreamPort),
      report: () => undefined,
    }),
  );
const MODEL = Buffer.from(JSON.stringify(modelRequest(ID)));

describe('a client that hangs up', () => {
  test.each([
    {
      name: 'before a forwarded reply (1)',
      path: '/api/event_logging/v2/batch',
      body: Buffer.from('{"events":[]}'),
      type: 'application/json',
      proxy: (port: number) => proxyWith(localForwarder(port)),
    },
    {
      name: 'before a restored streaming reply (2)',
      path: '/v1/messages',
      body: MODEL,
      type: 'text/event-stream',
      proxy: scrubbing,
    },
    {
      name: 'before a restored JSON reply (3)',
      path: '/v1/messages',
      body: MODEL,
      type: 'application/json',
      proxy: scrubbing,
    },
  ])(
    '$name: no exception, and the proxy serves the next request',
    async ({ path, body, type, proxy }) => {
      // Arrange
      const seen = uncaught();
      const { up, release } = await heldUpstream((response) => {
        response.writeHead(200, { 'content-type': type });
        response.end(
          type === 'text/event-stream' ? 'event: ping\ndata: {"type":"ping"}\n\n' : '{}',
        );
      });
      const { port } = await proxy(up.port);

      // Act
      await hangUp(port, path, body, release);
      const next = call(port, { path: '/api/hello', method: 'GET' });
      await release();

      // Assert
      expect(seen).toEqual([]);
      expect((await next).reply.statusCode).toBe(200);
    },
  );

  test('cuts a long streaming reply off at the upstream, never reading it to the end (4)', async () => {
    // Arrange: a reply that would go on until the upstream is told to stop.
    let closed: (finished: boolean) => void = () => undefined;
    const ended = new Promise<boolean>((resolve) => {
      closed = resolve;
    });
    const { up, release } = await heldUpstream((response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('event: ping\ndata: {"type":"ping"}\n\n');
      response.on('close', () => {
        closed(response.writableFinished);
      });
    });
    const { port } = await proxyWith(localForwarder(up.port));

    // Act
    await hangUp(port, '/v1/messages', Buffer.from('{}'), release);
    const outcome = await Promise.race([ended, wait(CUT_OFF_WITHIN_MS, 'still open')]);

    // Assert: closed before it finished, rather than left open or drained.
    expect(outcome).toBe(false);
  });

  test('mid-reply, after the headers: no exception (5)', async () => {
    // Arrange: the upstream sends a first part, then the rest once the client has gone.
    const seen = uncaught();
    let rest: () => void = () => undefined;
    const up = await upstream((request, response) => {
      if (request.url !== '/s') {
        response.end('ok');
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('event: ping\ndata: {"type":"ping"}\n\n');
      rest = () => response.end('event: ping\ndata: {"type":"ping"}\n\n');
    });
    const { port } = await proxyWith(localForwarder(up.port));
    const secure = await secureThrough(port);
    const firstPart = new Promise<void>((resolve) => {
      http
        .request(
          { method: 'GET', path: '/s', headers: { host: HOST }, createConnection: () => secure },
          (reply) => {
            reply.on('error', () => undefined);
            reply.once('data', () => {
              resolve();
            });
          },
        )
        .on('error', () => undefined)
        .end();
    });

    // Act
    await firstPart;
    secure.destroy();
    await wait(SETTLE_MS);
    rest();
    await wait(SETTLE_MS);

    // Assert
    expect(seen).toEqual([]);
    expect((await call(port, { path: '/api/hello', method: 'GET' })).reply.statusCode).toBe(200);
  });
});
