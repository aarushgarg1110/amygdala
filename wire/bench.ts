// npm run bench (#94): what the shared proxy costs with 1, 3 and 5 sessions at once, all local
// and fake: a recorded request with synthetic IDs, a local upstream answering with the recorded
// reply in the placeholders the request carried, and serve in its own process. By hand only.
import { spawn } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import tls from 'node:tls';
import { OpensslMinter } from '../src/certs.ts';
import { columns, insane, percentile, PLACEHOLDER, REAL_ID } from './bench-stats.ts';

const REPO = resolve(import.meta.dirname, '..');
const HOST = 'api.anthropic.com';
const SESSIONS = [1, 3, 5];
const PER_SESSION = Number(process.env.BENCH_REQUESTS ?? '50');
const POLL_MS = 100;
const MIB = 1024 * 1024;
const EXIT_INVALID = 2;
const FIXTURE = join(REPO, 'tests', 'fixtures', 'claude-code', 'read-tool-reply');
const REQUEST = readFileSync(join(FIXTURE, 'request.json'));
const RECORDED = readFileSync(join(FIXTURE, 'response.sse'), 'utf8');
// Marks the bench's own straight-to-upstream requests, which carry real IDs on purpose.
const DIRECT = 'x-bench-direct';

interface Timed {
  readonly ttfb: number;
  readonly total: number;
  readonly body: string;
}

/**
 * One POST of the recorded request on a new connection, timed from before it connects, so the
 * handshake counts on both paths: time to first byte, total time, and the reply.
 */
async function timed(
  connect: () => Promise<tls.TLSSocket>,
  headers: http.OutgoingHttpHeaders,
): Promise<Timed> {
  const start = performance.now();
  const socket = await connect();
  return new Promise((done, fail) => {
    const request = http.request(
      {
        method: 'POST',
        path: '/v1/messages',
        headers: { host: HOST, 'content-type': 'application/json', ...headers },
        createConnection: () => socket,
      },
      (reply) => {
        let ttfb = Number.NaN;
        const chunks: Buffer[] = [];
        reply.on('data', (chunk: Buffer) => {
          if (Number.isNaN(ttfb)) ttfb = performance.now() - start;
          chunks.push(chunk);
        });
        reply.on('end', () => {
          socket.destroy();
          done({ ttfb, total: performance.now() - start, body: Buffer.concat(chunks).toString() });
        });
      },
    );
    request.on('error', fail);
    request.end(REQUEST);
  });
}

async function main(): Promise<number> {
  const work = mkdtempSync(join(tmpdir(), 'amygdala-bench-driver-'));
  try {
    const certs = new OpensslMinter().mint([HOST]);
    const caFile = join(work, 'upstream-ca.pem');
    writeFileSync(caFile, certs.caPem);
    const key = createPrivateKey({ key: Buffer.from(certs.keyDer), format: 'der', type: 'pkcs8' })
      .export({ type: 'pkcs8', format: 'pem' })
      .toString();

    // The upstream answers in the placeholders it was sent, as Anthropic would.
    const reachedUpstream: string[] = [];
    const upstream = https.createServer({ key, cert: certs.certPem }, (request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = Buffer.concat(chunks).toString();
        if (request.headers[DIRECT] === undefined) reachedUpstream.push(body);
        const placeholders = [...new Set([...body.matchAll(PLACEHOLDER)].map(([found]) => found))];
        let next = 0;
        const reply =
          placeholders.length === 0
            ? RECORDED
            : RECORDED.replace(REAL_ID, () => String(placeholders[next++ % placeholders.length]));
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(reply);
      });
    });
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
    const upstreamPort = (upstream.address() as net.AddressInfo).port;

    const child = spawn(
      process.execPath,
      [join(REPO, 'wire', 'bench-server.ts'), String(upstreamPort), caFile],
      { stdio: ['pipe', 'pipe', 'inherit'] },
    );
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const nextLine = async () => String((await lines.next()).value);
    const { port, dir } = JSON.parse(await nextLine()) as { port: number; dir: string };
    const proxyCa = readFileSync(join(dir, 'ca.pem'), 'utf8');
    // One memory question at a time, so each answer is the one asked for.
    let asking = Promise.resolve();
    const memory = () => {
      const answer = asking.then(async () => {
        child.stdin.write('mem\n');
        return JSON.parse(await nextLine()) as NodeJS.MemoryUsage;
      });
      asking = answer.then(() => undefined);
      return answer;
    };

    const direct = () =>
      timed(
        async () => {
          const secure = tls.connect({
            port: upstreamPort,
            host: '127.0.0.1',
            servername: HOST,
            ca: certs.caPem,
          });
          await once(secure, 'secureConnect');
          return secure;
        },
        { [DIRECT]: '1' },
      );
    const proxied = () =>
      timed(async () => {
        const raw = net.connect(port, '127.0.0.1');
        raw.write(`CONNECT ${HOST}:443 HTTP/1.1\r\nHost: ${HOST}:443\r\n\r\n`);
        await once(raw, 'data');
        const secure = tls.connect({ socket: raw, servername: HOST, ca: proxyCa });
        await once(secure, 'secureConnect');
        return secure;
      }, {});

    const rows: string[][] = [
      [
        'sessions',
        'requests',
        'ttfb +p50 ms',
        'ttfb +p95 ms',
        'total +p50 ms',
        'total +p95 ms',
        'peak RSS MB',
        'peak heap MB',
        'RSS growth MB',
      ],
    ];
    const replies: string[] = [];
    for (const sessions of SESSIONS) {
      const before = await memory();
      let peakRss = before.rss;
      let peakHeap = before.heapUsed;
      const poll = { on: true };
      const poller = (async () => {
        while (poll.on) {
          const now = await memory();
          peakRss = Math.max(peakRss, now.rss);
          peakHeap = Math.max(peakHeap, now.heapUsed);
          await new Promise((done) => setTimeout(done, POLL_MS));
        }
      })();
      const addedTtfb: number[] = [];
      const addedTotal: number[] = [];
      await Promise.all(
        [...Array(sessions).keys()].map(async () => {
          for (let n = 0; n < PER_SESSION; n += 1) {
            const straight = await direct();
            const through = await proxied();
            addedTtfb.push(through.ttfb - straight.ttfb);
            addedTotal.push(through.total - straight.total);
            replies.push(through.body);
          }
        }),
      );
      poll.on = false;
      await poller;
      const after = await memory();
      const ms = (value: number) => value.toFixed(1);
      const mb = (bytes: number) => (bytes / MIB).toFixed(1);
      rows.push([
        String(sessions),
        String(sessions * PER_SESSION),
        ms(percentile(addedTtfb, 50)),
        ms(percentile(addedTtfb, 95)),
        ms(percentile(addedTotal, 50)),
        ms(percentile(addedTotal, 95)),
        mb(peakRss),
        mb(peakHeap),
        mb(after.rss - before.rss),
      ]);
    }
    child.stdin.write('stop\n');
    await once(child, 'exit');
    await new Promise((done) => upstream.close(done));

    const reasons = insane(reachedUpstream, replies);
    if (reasons.length > 0) {
      process.stdout.write(
        `${reasons.join('\n')}\nINVALID: the proxy didn't scrub or restore, so these numbers mean nothing\n`,
      );
      return EXIT_INVALID;
    }
    process.stdout.write(`${columns(rows).join('\n')}\n`);
    process.stdout.write(
      `every request reached the upstream scrubbed (${String(reachedUpstream.length)}), every reply came back restored\n`,
    );
    return 0;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

process.exitCode = await main();
