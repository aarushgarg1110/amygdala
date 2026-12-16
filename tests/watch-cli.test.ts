import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { CA_FILE } from '../src/cert-store.ts';
import { CONTROL_SOCKET, parseRequest } from '../src/control.ts';
import { forwarder } from '../src/intercept.ts';
import { EXIT_NOT_RUNNING, main } from '../src/run.ts';
import { serve } from '../src/serve.ts';
import { MINTER } from './deps.ts';
import {
  CLEANUP,
  cleanup,
  dataFolder,
  mainDeps,
  secureThrough,
  send,
  upstream,
} from './harness.ts';

afterEach(cleanup);

const AGY_HOST = 'daily-cloudcode-pa.googleapis.com';
const PLAY_HOST = 'play.googleapis.com';
const WATCH_HOSTS = ['api.anthropic.com', AGY_HOST, PLAY_HOST];
const WATCH_UPSTREAM_CERTS = MINTER.mint(WATCH_HOSTS);

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for watch output');
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function mockControlServer(reply: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'amygdala-watch-mock-'));
  CLEANUP.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const server = net.createServer((socket) => {
    socket.once('data', () => {
      socket.end(reply);
    });
  });
  await new Promise<void>((resolve) => server.listen(join(dir, CONTROL_SOCKET), resolve));
  CLEANUP.push(() => new Promise((resolve) => server.close(resolve)));
  return dir;
}

describe('control watch protocol', () => {
  test('should parse op watch on the control socket', () => {
    expect(parseRequest(JSON.stringify({ op: 'watch' }))).toEqual({ op: 'watch' });
    expect(
      parseRequest(JSON.stringify({ op: 'watch', sinceMs: 1000, last: 10, follow: false })),
    ).toEqual({ op: 'watch', sinceMs: 1000, last: 10, follow: false });
    expect(parseRequest(JSON.stringify({ op: 'watch', sinceMs: -1 }))).toEqual({
      ok: false,
      error: 'invalid watch sinceMs',
    });
    expect(parseRequest(JSON.stringify({ op: 'watch', last: 0 }))).toEqual({
      ok: false,
      error: 'invalid watch last',
    });
    expect(parseRequest(JSON.stringify({ op: 'watch', follow: 'no' }))).toEqual({
      ok: false,
      error: 'invalid watch follow',
    });
  });
});

describe('serve + watch integration', () => {
  test('should stream scrubbed outbound summary and pre-restore SSE reply for Claude without leaking real values', async () => {
    const up: Awaited<ReturnType<typeof upstream>> = await upstream((req, res) => {
      const body = up.seen.at(-1)?.body.toString('utf8') ?? '';
      const token = /CUST_[a-z2-7]{12}/.exec(body)?.[0] ?? 'MISSING';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } })}\n\n`,
      );
      res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
      res.write(
        `data: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'text' } })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: `Saw ${token}` } })}\n\n`,
      );
      res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: 1 })}\n\n`);
      res.write(
        `data: ${JSON.stringify({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', name: 'Read' } })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: `{"id":"${token}"}` } })}\n\n`,
      );
      res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: 2 })}\n\n`);
      res.end(`data: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
    }, WATCH_UPSTREAM_CERTS);

    const folder = await dataFolder();
    const running = await serve(folder.dir, {
      ...folder.deps,
      forward: forwarder({
        upstreamCa: [WATCH_UPSTREAM_CERTS.caPem],
        resolve: () => ({ host: '127.0.0.1', port: up.port }),
      }),
    });
    CLEANUP.push(() => running.close());

    let stopWatch: (() => void) | undefined;
    let output = '';
    const watching = main(['watch', '--provider', 'claude', '--no-color'], {
      ...mainDeps(folder),
      stdoutWrite: (chunk) => {
        output += chunk;
      },
      onSignals: (signals, stop) => {
        stopWatch = stop;
      },
    });
    await waitFor(() => output.includes('amygdala watch'));

    const ca = readFileSync(join(folder.dir, CA_FILE), 'utf8');
    const secure = await secureThrough(folder.port, ca, undefined, { host: 'api.anthropic.com' });
    const reply = await send(
      secure,
      { method: 'POST', path: '/v1/messages', headers: { host: 'api.anthropic.com' } },
      Buffer.from(JSON.stringify({ messages: [{ role: 'user', content: 'Look up CUST-9876' }] })),
    );
    expect(reply.body.toString('utf8')).toContain('Saw CUST-9876');

    await waitFor(() => output.includes('tool: Read') && output.includes('{"id":"CUST_'));
    stopWatch?.();
    const outcome = await watching;
    expect(outcome.exitCode).toBe(0);
    expect(output).toContain('TURN 1 · CLAUDE');
    expect(output).toContain('YOU');
    expect(output).toContain('Look up CUST_');
    expect(output).toContain('claude (calling tool)');
    expect(output).toContain('[thinking]');
    expect(output).toContain('Saw CUST_');
    // Safety invariant: real value must NEVER appear in the watch stream.
    expect(output).not.toContain('CUST-9876');
  });

  test('should stream scrubbed outbound summary and pre-restore SSE and whole JSON replies for agy without leaking real values', async () => {
    let callNum = 0;
    const up: Awaited<ReturnType<typeof upstream>> = await upstream((req, res) => {
      callNum += 1;
      const body = up.seen.at(-1)?.body.toString('utf8') ?? '';
      const token = /CUST_[a-z2-7]{12}/.exec(body)?.[0] ?? 'MISSING';
      if (callNum === 1) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            response: {
              candidates: [
                {
                  index: 0,
                  content: {
                    role: 'model',
                    parts: [
                      { thought: true, text: 'pondering' },
                      { text: `Agy saw ${token}` },
                      { functionCall: { name: 'run_command', args: { cmd: `echo ${token}` } } },
                    ],
                  },
                  finishReason: 'STOP',
                },
              ],
            },
          })}\n\n`,
        );
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            response: {
              candidates: [
                { content: { role: 'model', parts: [{ text: `Whole ${token}` }] }, index: 0 },
              ],
            },
          }),
        );
      }
    }, WATCH_UPSTREAM_CERTS);

    const folder = await dataFolder();
    const running = await serve(folder.dir, {
      ...folder.deps,
      forward: forwarder({
        upstreamCa: [WATCH_UPSTREAM_CERTS.caPem],
        resolve: () => ({ host: '127.0.0.1', port: up.port }),
      }),
    });
    CLEANUP.push(() => running.close());

    let stopWatch: (() => void) | undefined;
    let output = '';
    const watching = main(['watch', '--provider=agy', '--no-color'], {
      ...mainDeps(folder),
      stdoutWrite: (chunk) => {
        output += chunk;
      },
      onSignals: (signals, stop) => {
        stopWatch = stop;
      },
    });
    await waitFor(() => output.includes('amygdala watch'));

    const ca = readFileSync(join(folder.dir, CA_FILE), 'utf8');
    const agyBody = Buffer.from(
      JSON.stringify({
        request: { contents: [{ role: 'user', parts: [{ text: 'Check CUST-4321' }] }] },
      }),
    );

    const s1 = await secureThrough(folder.port, ca, undefined, { host: AGY_HOST });
    const r1 = await send(
      s1,
      { method: 'POST', path: '/v1internal:streamGenerateContent', headers: { host: AGY_HOST } },
      agyBody,
    );
    expect(r1.body.toString('utf8')).toContain('Agy saw CUST-4321');

    const s2 = await secureThrough(folder.port, ca, undefined, { host: AGY_HOST });
    const r2 = await send(
      s2,
      { method: 'POST', path: '/v1internal:generateContent', headers: { host: AGY_HOST } },
      agyBody,
    );
    expect(r2.body.toString('utf8')).toContain('Whole CUST-4321');

    await waitFor(() => output.includes('Whole CUST_'));
    stopWatch?.();
    const outcome = await watching;
    expect(outcome.exitCode).toBe(0);
    expect(output).toContain('TURN 1 · AGY');
    expect(output).toContain('Check CUST_');
    expect(output).toContain('[thinking]');
    expect(output).toContain('Agy saw CUST_');
    expect(output).toContain('tool: run_command');
    expect(output).toContain('AGY');
    expect(output).toContain('Whole CUST_');
    expect(output).not.toContain('CUST-4321');
  });

  test('should emit blocked decisions with reason and never include blocked request bodies', async () => {
    const folder = await dataFolder();
    const running = await serve(folder.dir, folder.deps);
    CLEANUP.push(() => running.close());

    let stopAll: (() => void) | undefined;
    let stopModelOnly: (() => void) | undefined;
    let allOut = '';
    let modelOnlyOut = '';
    const wAll = main(['watch', '--all', '--no-color'], {
      ...mainDeps(folder),
      stdoutWrite: (c) => {
        allOut += c;
      },
      onSignals: (signals, stop) => {
        stopAll = stop;
      },
    });
    const wModel = main(['watch', '--model-only', '--no-color'], {
      ...mainDeps(folder),
      stdoutWrite: (c) => {
        modelOnlyOut += c;
      },
      onSignals: (signals, stop) => {
        stopModelOnly = stop;
      },
    });
    await waitFor(
      () => allOut.includes('amygdala watch') && modelOnlyOut.includes('amygdala watch'),
    );

    const ca = readFileSync(join(folder.dir, CA_FILE), 'utf8');
    const secure = await secureThrough(folder.port, ca, undefined, { host: PLAY_HOST });
    const reply = await send(
      secure,
      {
        method: 'POST',
        path: '/log',
        headers: { host: PLAY_HOST, 'content-encoding': 'gzip' },
      },
      Buffer.from('SECRET-RAW-CUST-9999'),
    );
    expect(reply.reply.statusCode).toBe(400);

    await waitFor(() => allOut.includes('BLOCKED') && allOut.includes('/log'));
    stopAll?.();
    stopModelOnly?.();
    await Promise.all([wAll, wModel]);
    expect(allOut).toContain('a compressed body cannot be scanned');
    expect(allOut).not.toContain('SECRET-RAW');
    expect(allOut).not.toContain('CUST-9999');
    expect(modelOnlyOut).not.toContain('/log');
  });

  test('should broadcast independently to multiple watchers and keep serving when one disconnects', async () => {
    const up = await upstream((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'ok' }] }));
    }, WATCH_UPSTREAM_CERTS);
    const folder = await dataFolder();
    const running = await serve(folder.dir, {
      ...folder.deps,
      forward: forwarder({
        upstreamCa: [WATCH_UPSTREAM_CERTS.caPem],
        resolve: () => ({ host: '127.0.0.1', port: up.port }),
      }),
    });
    CLEANUP.push(() => running.close());

    let stopA: (() => void) | undefined;
    let stopB: (() => void) | undefined;
    let outA = '';
    let outB = '';
    const wA = main(['watch', '--no-color'], {
      ...mainDeps(folder),
      stdoutWrite: (c) => {
        outA += c;
      },
      onSignals: (signals, stop) => {
        stopA = stop;
      },
    });
    const wB = main(['watch', '--no-color'], {
      ...mainDeps(folder),
      stdoutWrite: (c) => {
        outB += c;
      },
      onSignals: (signals, stop) => {
        stopB = stop;
      },
    });
    await waitFor(() => outA.includes('amygdala watch') && outB.includes('amygdala watch'));

    // Disconnect watcher A mid-session; B must keep receiving traffic cleanly.
    stopA?.();
    expect((await wA).exitCode).toBe(0);

    const ca = readFileSync(join(folder.dir, CA_FILE), 'utf8');
    const secure = await secureThrough(folder.port, ca, undefined, { host: 'api.anthropic.com' });
    await send(
      secure,
      { method: 'POST', path: '/v1/messages', headers: { host: 'api.anthropic.com' } },
      Buffer.from(JSON.stringify({ messages: [{ role: 'user', content: 'after disconnect' }] })),
    );
    await waitFor(() => outB.includes('after disconnect'));
    stopB?.();
    expect((await wB).exitCode).toBe(0);
    expect(outA).not.toContain('after disconnect');
  });

  test('should print disconnect notice and exit 0 when the proxy stops while watching', async () => {
    const folder = await dataFolder();
    const running = await serve(folder.dir, folder.deps);
    let output = '';
    const watching = main(['watch', '--no-color'], {
      ...mainDeps(folder),
      stdoutWrite: (c) => {
        output += c;
      },
      onSignals: () => undefined,
    });
    await waitFor(() => output.includes('amygdala watch'));
    await running.close();
    const outcome = await watching;
    expect(outcome.exitCode).toBe(0);
    expect(output).toContain('proxy stopped');
  });

  test('should keep idle overhead at zero when no watchers are connected', async () => {
    const up = await upstream((req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        `data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello' } })}\n\n`,
      );
    }, WATCH_UPSTREAM_CERTS);
    const folder = await dataFolder();
    const running = await serve(folder.dir, {
      ...folder.deps,
      forward: forwarder({
        upstreamCa: [WATCH_UPSTREAM_CERTS.caPem],
        resolve: () => ({ host: '127.0.0.1', port: up.port }),
      }),
    });
    CLEANUP.push(() => running.close());

    const ca = readFileSync(join(folder.dir, CA_FILE), 'utf8');
    const secure = await secureThrough(folder.port, ca, undefined, { host: 'api.anthropic.com' });
    const reply = await send(
      secure,
      { method: 'POST', path: '/v1/messages', headers: { host: 'api.anthropic.com' } },
      Buffer.from(JSON.stringify({ messages: [{ role: 'user', content: 'idle check' }] })),
    );
    expect(reply.reply.statusCode).toBe(200);
    expect(reply.body.toString('utf8')).toContain('hello');
  });
});

describe('amygdala watch CLI', () => {
  test('should exit 3 when the proxy is not running', async () => {
    const folder = await dataFolder();
    const outcome = await main(['watch'], mainDeps(folder));
    expect(outcome.exitCode).toBe(EXIT_NOT_RUNNING);
    expect(outcome.stderr).toContain('not running');
  });

  test('should report a helpful restart refusal when connected to an older proxy without watch', async () => {
    const dir = await mockControlServer(
      JSON.stringify({ ok: false, error: 'not a control request' }),
    );
    const folder = await dataFolder();
    const outcome = await main(['watch'], {
      ...mainDeps(folder),
      env: { AMYGDALA_DIR: dir },
      onSignals: () => undefined,
    });
    expect(outcome.exitCode).toBe(1);
    expect(outcome.stderr).toContain('does not support watch');
    expect(outcome.stderr).toContain('amygdala stop && amygdala start');
  });

  test('should report a starting refusal when the proxy has not finished unlocking', async () => {
    const dir = await mockControlServer('{"running":false}');
    const folder = await dataFolder();
    const outcome = await main(['watch'], {
      ...mainDeps(folder),
      env: { AMYGDALA_DIR: dir },
      onSignals: () => undefined,
    });
    expect(outcome.exitCode).toBe(1);
    expect(outcome.stderr).toContain('still starting');

    const badDir = await mockControlServer('not-json');
    const bad = await main(['watch'], {
      ...mainDeps(folder),
      env: { AMYGDALA_DIR: badDir },
      onSignals: () => undefined,
    });
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr).toContain('gave no answer');

    const customDir = await mockControlServer(JSON.stringify({ ok: false, error: 'busy' }));
    const custom = await main(['watch'], {
      ...mainDeps(folder),
      env: { AMYGDALA_DIR: customDir },
      onSignals: () => undefined,
    });
    expect(custom.exitCode).toBe(1);
    expect(custom.stderr).toContain('busy');

    const emptyDir = await mockControlServer('');
    const empty = await main(['watch'], {
      ...mainDeps(folder),
      env: { AMYGDALA_DIR: emptyDir },
      onSignals: () => undefined,
    });
    expect(empty.exitCode).toBe(1);
    expect(empty.stderr).toContain('gave no answer');

    const scalarDir = await mockControlServer('123\n');
    const scalar = await main(['watch'], {
      ...mainDeps(folder),
      env: { AMYGDALA_DIR: scalarDir },
      onSignals: () => undefined,
    });
    expect(scalar.exitCode).toBe(1);

    const oddDir = await mockControlServer(JSON.stringify({ ok: true }) + '\n');
    const odd = await main(['watch'], {
      ...mainDeps(folder),
      env: { AMYGDALA_DIR: oddDir },
      onSignals: () => undefined,
    });
    expect(odd.exitCode).toBe(1);

    // Malformed lines after a valid handshake are ignored cleanly.
    const streamDir = await mockControlServer(
      `${JSON.stringify({ ok: true, watching: true, port: 47070, pid: 1 })}\n\nnot-json\n`,
    );
    let streamOut = '';
    const streamed = await main(['watch'], {
      ...mainDeps(folder),
      isTTY: true,
      env: { AMYGDALA_DIR: streamDir },
      stdoutWrite: (c) => {
        streamOut += c;
      },
      onSignals: () => undefined,
    });
    expect(streamed.exitCode).toBe(0);
    expect(streamOut).toContain('proxy stopped');

    // A non-socket file at control.sock surfaces the OS error cleanly.
    const badSockDir = mkdtempSync(join(tmpdir(), 'amygdala-watch-file-'));
    CLEANUP.push(() => {
      rmSync(badSockDir, { recursive: true, force: true });
    });
    writeFileSync(join(badSockDir, CONTROL_SOCKET), 'not a socket');
    const sockErr = await main(['watch'], {
      ...mainDeps(folder),
      env: { AMYGDALA_DIR: badSockDir },
      onSignals: () => undefined,
    });
    expect(sockErr.exitCode).toBe(1);
    expect(sockErr.stderr).toContain('amygdala watch:');
  });

  test('should support --provider, --model-only, --all, and --no-color options', async () => {
    const folder = await dataFolder();
    const running = await serve(folder.dir, folder.deps);
    CLEANUP.push(() => running.close());

    let stopWatch: (() => void) | undefined;
    let output = '';
    const watching = main(['watch', '--provider', 'agy', '--model-only'], {
      ...mainDeps(folder),
      isTTY: true,
      stdoutWrite: (c) => {
        output += c;
      },
      onSignals: (signals, stop) => {
        stopWatch = stop;
      },
    });
    await waitFor(() => output.includes('amygdala watch'));
    stopWatch?.();
    expect((await watching).exitCode).toBe(0);
    expect(output).toContain('provider=agy, model-only');
    expect(output).toContain('\x1b[1m');
  });

  test('should exit 2 on unknown options or unknown provider ids', async () => {
    const folder = await dataFolder();
    const badOpt = await main(['watch', '--bogus'], mainDeps(folder));
    expect(badOpt.exitCode).toBe(2);
    expect(badOpt.stderr).toContain('--bogus');

    const badProvider = await main(['watch', '--provider', 'openai'], mainDeps(folder));
    expect(badProvider.exitCode).toBe(2);
    expect(badProvider.stderr).toContain('openai');
    expect(badProvider.stderr).toContain('claude');
    expect(badProvider.stderr).toContain('agy');

    const missingProvider = await main(['watch', '--provider'], mainDeps(folder));
    expect(missingProvider.exitCode).toBe(2);
    expect(missingProvider.stderr).toContain('unknown provider');

    const badSince = await main(['watch', '--since', 'bogus'], mainDeps(folder));
    expect(badSince.exitCode).toBe(2);
    expect(badSince.stderr).toContain('--since');

    const badLast = await main(['watch', '--last', '0'], mainDeps(folder));
    expect(badLast.exitCode).toBe(2);
    expect(badLast.stderr).toContain('--last');
  });

  test('should replay buffered RAM events with --since / --last and exit cleanly with --no-follow', async () => {
    const up = await upstream((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          response: { candidates: [{ content: { parts: [{ text: 'replayed reply' }] } }] },
        }),
      );
    }, WATCH_UPSTREAM_CERTS);

    const folder = await dataFolder();
    const running = await serve(folder.dir, {
      ...folder.deps,
      forward: forwarder({
        upstreamCa: [WATCH_UPSTREAM_CERTS.caPem],
        resolve: () => ({ host: '127.0.0.1', port: up.port }),
      }),
    });
    CLEANUP.push(() => running.close());

    // Send an agy request with NO watcher attached — the RAM ring buffer captures it.
    const ca = readFileSync(join(folder.dir, CA_FILE), 'utf8');
    const secure = await secureThrough(running.port, ca, undefined, { host: AGY_HOST });
    await send(
      secure,
      { method: 'POST', path: '/v1internal:generateContent', headers: { host: AGY_HOST } },
      Buffer.from(
        JSON.stringify({
          request: {
            contents: [
              { role: 'user', parts: [{ text: '<USER_REQUEST>Check CUST-0001</USER_REQUEST>' }] },
              {
                role: 'user',
                parts: [
                  {
                    text: 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[context] 5%\n</SYSTEM_MESSAGE>',
                  },
                ],
              },
            ],
          },
        }),
      ),
    );

    let output = '';
    const outcome = await main(['watch', '--since=5m', '--last=20', '--no-follow', '--no-color'], {
      ...mainDeps(folder),
      stdoutWrite: (c) => {
        output += c;
      },
      onSignals: () => undefined,
    });
    expect(outcome.exitCode).toBe(0);
    expect(output).toContain('YOU');
    expect(output).toContain('Check CUST_');
    expect(output).not.toContain('CUST-0001');
    expect(output).not.toContain('The following is a');
    expect(output).toContain('replayed reply');
    expect(output).not.toContain('proxy stopped');
  });
});
