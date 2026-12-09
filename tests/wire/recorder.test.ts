// D1b (#71): the wire test's recorder, on local TLS: a local client in front, a local upstream
// behind. Row numbers are #71's.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { afterEach, describe, expect, test } from 'vitest';
import { readRecording, startRecorder, type Recorder } from '../../wire/recorder.ts';
import {
  CLEANUP,
  cleanup,
  connectTo,
  freePort,
  handshake,
  HOST,
  keyPem,
  PROXY_CERTS,
  secureThrough,
  send,
  UPSTREAM_CERTS,
  upstream,
} from '../harness.ts';

afterEach(cleanup);

/** A recorder for HOST in a fresh folder, sending what it saves to `upstreamPort` on localhost. */
async function recorder(upstreamPort: number) {
  const dir = mkdtempSync(join(tmpdir(), 'amyg-rec-'));
  CLEANUP.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const started = await startRecorder({
    dir,
    certPem: PROXY_CERTS.certPem,
    keyPem: keyPem(PROXY_CERTS),
    hosts: [HOST],
    upstream: () => ({ host: '127.0.0.1', port: upstreamPort, ca: [UPSTREAM_CERTS.caPem] }),
  });
  CLEANUP.push(() => started.close());
  return { dir, ...started };
}

// The two ways in: CONNECT, as from Claude Code, and TLS straight, as from amygdala's forwarder.
const overConnect = (to: Recorder) => secureThrough(to.proxyPort);
const ROUTES = [
  { route: 'over CONNECT', open: overConnect },
  {
    route: 'over direct TLS',
    open: (to: Recorder) =>
      handshake(
        tls.connect({
          port: to.directPort,
          host: '127.0.0.1',
          servername: HOST,
          ca: PROXY_CERTS.caPem,
        }),
      ),
  },
];
const EVERY_BYTE = Buffer.from([...Array(256).keys()]);

describe('recording (R1)', () => {
  test.each(ROUTES)(
    'saves the method, host, URL, headers and body exactly $route',
    async ({ open }) => {
      // Arrange
      const up = await upstream((request, response) => response.end('ok'));
      const started = await recorder(up.port);

      // Act
      await send(
        await open(started),
        {
          method: 'POST',
          path: '/v1/messages?beta=true',
          headers: { 'X-Note': 'Jinx', 'x-dup': ['a', 'b'] },
        },
        EVERY_BYTE,
      );

      // Assert
      const { requests, tunneled } = readRecording(started.dir);
      expect(requests.map(({ n, method, host, url }) => ({ n, method, host, url }))).toEqual([
        { n: 1, method: 'POST', host: HOST, url: '/v1/messages?beta=true' },
      ]);
      const headers = requests[0]?.headers;
      expect(headers).toContainEqual(['X-Note', 'Jinx']);
      expect(headers).toContainEqual(['x-dup', 'a']);
      expect(headers).toContainEqual(['x-dup', 'b']);
      expect(headers).toContainEqual(['host', HOST]);
      expect(requests[0]?.body.equals(EVERY_BYTE)).toBe(true);
      expect(tunneled).toEqual([]);
    },
  );

  test.each(ROUTES)(
    'forwards the request to the upstream and streams the reply back $route',
    async ({ open }) => {
      // Arrange: the upstream holds its reply open until the client has seen the first part.
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const up = await upstream((request, response) => {
        response.writeHead(201, { 'x-reply': 'yes' });
        response.write('one ');
        void held.then(() => response.end('two'));
      });
      const started = await recorder(up.port);

      // Act: the first part releases the upstream, which works only if it wasn't buffered.
      const { reply, body } = await send(
        await open(started),
        { method: 'POST', path: '/v1/x', headers: { 'x-note': 'Jinx' } },
        Buffer.from('hello'),
        release,
      );

      // Assert
      expect([reply.statusCode, reply.headers['x-reply'], body.toString()]).toEqual([
        201,
        'yes',
        'one two',
      ]);
      expect(up.seen.map(({ method, url, servername }) => ({ method, url, servername }))).toEqual([
        { method: 'POST', url: '/v1/x', servername: HOST },
      ]);
      expect([up.seen[0]?.headers['x-note'], up.seen[0]?.body.toString()]).toEqual([
        'Jinx',
        'hello',
      ]);
    },
  );

  test('numbers requests from 1 in the order they arrive', async () => {
    const up = await upstream((request, response) => response.end('ok'));
    const started = await recorder(up.port);
    const secure = await overConnect(started);
    for (const path of ['/one', '/two', '/three']) {
      await send(secure, { method: 'GET', path, headers: { connection: 'keep-alive' } });
    }
    const { requests } = readRecording(started.dir);
    expect(requests.map(({ n, url }) => [n, url])).toEqual([
      [1, '/one'],
      [2, '/two'],
      [3, '/three'],
    ]);
  });

  test('answers 502, and still saves the request, when the upstream is down', async () => {
    const started = await recorder(await freePort());
    const { reply } = await send(await overConnect(started), {
      method: 'POST',
      path: '/v1/messages',
    });
    expect(reply.statusCode).toBe(502);
    expect(readRecording(started.dir).requests.map((request) => request.url)).toEqual([
      '/v1/messages',
    ]);
  });

  test('cuts the client off when the upstream dies mid-reply', async () => {
    // Arrange: the upstream sends its headers and a first part, then drops the connection.
    const up = await upstream((request, response) => {
      response.writeHead(200);
      response.write('partial', () => response.socket?.destroy());
    });
    const started = await recorder(up.port);
    const secure = await overConnect(started);

    // Act
    const outcome = await new Promise<string>((resolve) => {
      const request = http.request(
        { method: 'GET', path: '/', headers: { host: HOST }, createConnection: () => secure },
        (reply) => {
          reply.resume();
          reply.on('end', () => {
            resolve('ended');
          });
          reply.on('error', () => {
            resolve('cut off');
          });
          reply.on('aborted', () => {
            resolve('cut off');
          });
        },
      );
      request.on('error', () => {
        resolve('cut off');
      });
      request.end();
    });

    // Assert: never a reply that looks whole.
    expect(outcome).toBe('cut off');
  });

  test('keeps running and drops a late reply when the client hung up first (#120)', async () => {
    // Arrange: the upstream answers only once released, after the client has gone, as a claude -p
    // that exits between turns leaves one of its requests waiting.
    let arrived: () => void = () => undefined;
    const seen = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const up = await upstream((request, response) => {
      if (request.url === '/late') {
        arrived();
        void held.then(() => response.end('too late'));
      } else response.end('ok');
    });
    const started = await recorder(up.port);
    const first = await overConnect(started);

    // Act: send, wait for the upstream to have it, hang up, then let the upstream answer.
    first.write(`GET /late HTTP/1.1\r\nhost: ${HOST}\r\n\r\n`);
    await seen;
    first.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const { reply, body } = await send(await overConnect(started), {
      method: 'GET',
      path: '/next',
    });

    // Assert: the recorder still answers, and both requests are saved.
    expect([reply.statusCode, body.toString()]).toEqual([200, 'ok']);
    expect(readRecording(started.dir).requests.map((request) => request.url)).toEqual([
      '/late',
      '/next',
    ]);
  });

  test('refuses a saved file that is not a saved request', () => {
    const dir = mkdtempSync(join(tmpdir(), 'amyg-rec-'));
    CLEANUP.push(() => {
      rmSync(dir, { recursive: true, force: true });
    });
    writeFileSync(join(dir, '0001.json'), JSON.stringify({ n: 1, method: 'GET' }));
    expect(() => readRecording(dir)).toThrow('0001.json is not a saved request');
  });

  test('takes the host from the Host header when the client sends no server name', async () => {
    // Arrange: a client connecting by IP address sends no SNI.
    const up = await upstream((request, response) => response.end('ok'));
    const started = await recorder(up.port);
    const secure = await handshake(
      tls.connect({
        port: started.directPort,
        host: '127.0.0.1',
        ca: PROXY_CERTS.caPem,
        checkServerIdentity: () => undefined,
      }),
    );

    // Act
    await send(secure, { method: 'GET', path: '/' });

    // Assert
    expect(readRecording(started.dir).requests.map((request) => request.host)).toEqual([HOST]);
  });

  test('answers anything but CONNECT on its proxy port with 405', async () => {
    const started = await recorder(await freePort());
    const status = await new Promise<number | undefined>((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port: started.proxyPort, path: '/' }, (reply) => {
          reply.resume();
          resolve(reply.statusCode);
        })
        .on('error', reject);
    });
    expect(status).toBe(405);
  });
});

describe('tunneling (R2)', () => {
  test("tunnels a host it doesn't intercept with its bytes unchanged, saving only its name", async () => {
    // Arrange: an echo server stands in for the other host; the CONNECT arrives with early bytes.
    const echo = net.createServer((socket) => socket.pipe(socket));
    await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve));
    CLEANUP.push(() => new Promise((resolve) => echo.close(resolve)));
    const echoPort = (echo.address() as net.AddressInfo).port;
    const started = await recorder(await freePort());
    const early = Buffer.from('early ');
    const raw = net.connect(started.proxyPort, '127.0.0.1');
    CLEANUP.push(() => raw.destroy());

    // Act: once the tunnel is up, every byte value goes through it.
    raw.write(Buffer.concat([Buffer.from(connectTo('127.0.0.1', echoPort)), early]));
    const back = await new Promise<Buffer>((resolve) => {
      const chunks: Buffer[] = [];
      let sent = false;
      raw.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        const all = Buffer.concat(chunks);
        const end = all.indexOf('\r\n\r\n');
        if (end < 0) return;
        if (!sent) {
          sent = true;
          raw.write(EVERY_BYTE);
        }
        const rest = all.subarray(end + 4);
        if (rest.length >= early.length + EVERY_BYTE.length) resolve(rest);
      });
    });

    // Assert
    expect(back.equals(Buffer.concat([early, EVERY_BYTE]))).toBe(true);
    expect(readRecording(started.dir)).toEqual({ requests: [], tunneled: ['127.0.0.1'] });
  });
});

describe('independence', () => {
  test('imports nothing but node: modules', () => {
    for (const file of ['wire/recorder.ts', 'wire/recorder-main.ts']) {
      const source = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
      const specifiers = [...source.matchAll(/\bfrom\s+'([^']+)'/g)].map((match) => match[1]);
      expect(specifiers.length).toBeGreaterThan(0);
      expect(
        specifiers.filter(
          (specifier) => !specifier?.startsWith('node:') && specifier !== './recorder.ts',
        ),
      ).toEqual([]);
    }
  });
});
