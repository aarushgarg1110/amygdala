// B4 (#90): the audit log. Rows are the issue's.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { AUDIT_FILE, AuditError, openAudit } from '../src/audit.ts';
import { CA_FILE } from '../src/cert-store.ts';
import { main } from '../src/run.ts';
import { serve } from '../src/serve.ts';
import { search } from '../wire/search.ts';
import {
  CLEANUP,
  cleanup,
  connectTo,
  dataFolder,
  ID,
  mainDeps,
  modelRequest,
  secureThrough,
  send,
  type Folder,
} from './harness.ts';

afterEach(cleanup);

const OWNER_ONLY = 0o600;

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'amyg-audit-'));
  CLEANUP.push(() => {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const linesOf = (dir: string, file = AUDIT_FILE) =>
  readFileSync(join(dir, file), 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);

describe('the audit file', () => {
  test('writes one JSON line per entry, owner-only (1)', () => {
    const dir = tempDir();
    const audit = openAudit(dir);
    audit.write({ action: 'forwarded', n: 1 });
    audit.write({ action: 'blocked', n: 2 });
    expect(linesOf(dir)).toEqual([
      { action: 'forwarded', n: 1 },
      { action: 'blocked', n: 2 },
    ]);
    expect(statSync(join(dir, AUDIT_FILE)).mode & 0o777).toBe(OWNER_ONLY);
  });

  test('rotates past its size, shifting old files and dropping the oldest (7)', () => {
    // Arrange: room for two lines a file, and two old files kept.
    const dir = tempDir();
    const line = JSON.stringify({ n: 0 }).length + 1;
    const audit = openAudit(dir, { maxBytes: line * 2, kept: 2 });

    // Act: seven lines, so four files' worth.
    for (let n = 1; n <= 7; n += 1) audit.write({ n });

    // Assert: the newest in audit.jsonl, the two before it kept, the oldest dropped.
    expect(linesOf(dir)).toEqual([{ n: 7 }]);
    expect(linesOf(dir, 'audit.1.jsonl')).toEqual([{ n: 5 }, { n: 6 }]);
    expect(linesOf(dir, 'audit.2.jsonl')).toEqual([{ n: 3 }, { n: 4 }]);
    expect(existsSync(join(dir, 'audit.3.jsonl'))).toBe(false);
    expect(statSync(join(dir, AUDIT_FILE)).mode & 0o777).toBe(OWNER_ONLY);
  });

  test.each([
    {
      name: 'a folder where the file should be',
      breakIt: (dir: string) => {
        mkdirSync(join(dir, AUDIT_FILE));
      },
      code: 'EISDIR',
    },
    {
      name: 'a folder it may not read',
      breakIt: (dir: string) => {
        chmodSync(dir, 0o000);
      },
      code: 'EACCES',
    },
  ])('throws an AuditError naming the code for $name (8)', ({ breakIt, code }) => {
    const dir = tempDir();
    breakIt(dir);
    const write = () => {
      openAudit(dir).write({ n: 1 });
    };
    expect(write).toThrow(AuditError);
    expect(write).toThrow(`the audit log can't be written (${code})`);
  });
});

/** serve on a fresh data folder, its stderr lines collected; stopped after the test. */
async function serving(folder: Folder, logRequests?: boolean) {
  const running = await serve(folder.dir, {
    ...folder.deps,
    ...(logRequests === undefined ? {} : { logRequests }),
  });
  let stopped = false;
  CLEANUP.push(async () => {
    if (!stopped) await running.close();
  });
  return {
    stop: async () => {
      stopped = true;
      await running.close();
    },
  };
}

async function through(folder: Folder, path: string, body: object | string) {
  const ca = readFileSync(join(folder.dir, CA_FILE), 'utf8');
  const secure = await secureThrough(folder.port, ca);
  const bytes = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return send(secure, { method: 'POST', path }, bytes);
}

const requestLines = (folder: Folder) =>
  linesOf(folder.dir).filter((line) => line.event === undefined);

describe('the audit log through serve', () => {
  test('writes a line for a tokenized, a forwarded and a blocked request (1)', async () => {
    // Arrange
    const folder = await dataFolder();
    await serving(folder);

    // Act
    await through(folder, '/v1/messages', modelRequest(ID));
    await through(folder, '/api/event_logging/v2/batch', { events: [] });
    await through(folder, '/api/event_logging/v2/batch', { note: ID });

    // Assert
    const [tokenized, forwarded, blocked] = requestLines(folder);
    expect(tokenized).toMatchObject({
      action: 'tokenized',
      host: 'api.anthropic.com',
      method: 'POST',
      path: '/v1/messages',
      hits: { 'pattern:customer-id': 5 },
      images: 0,
      documents: 0,
      thread: false,
    });
    expect(Object.keys(tokenized ?? {})).not.toContain('reason');
    expect(forwarded).toMatchObject({ action: 'forwarded', path: '/api/event_logging/v2/batch' });
    expect(blocked).toMatchObject({ action: 'blocked', reason: expect.any(String) as unknown });
    for (const line of requestLines(folder)) {
      expect(Number.isNaN(Date.parse(String(line.time)))).toBe(false);
    }
  });

  test('never holds the value in any form the wire test searches (2)', async () => {
    const folder = await dataFolder();
    await serving(folder);
    await through(folder, '/v1/messages', modelRequest(ID));
    await through(folder, `/api/event_logging/v2/batch/${ID}`, { note: ID });
    const body = readFileSync(join(folder.dir, AUDIT_FILE));
    const recorded = { n: 1, method: '', host: '', url: '', headers: [], body };
    expect(search([recorded], [{ route: 'audit', value: ID }]).hits).toEqual([]);
  });

  test('shows a placeholder for a value in a blocked path (3)', async () => {
    const folder = await dataFolder();
    await serving(folder);
    await through(folder, `/api/event_logging/v2/batch/${ID}`, { events: [] });
    // The data folder has its own key, so the placeholder's letters are its own.
    const line = requestLines(folder)[0];
    expect(line?.action).toBe('blocked');
    expect(line?.path).toMatch(/^\/api\/event_logging\/v2\/batch\/CUST_[a-z2-7]+$/);
  });

  test('counts images and documents (4)', async () => {
    const folder = await dataFolder();
    await serving(folder);
    const media = (type: string, mediaType: string) => ({
      type,
      source: { type: 'base64', media_type: mediaType, data: 'AAAA' },
    });
    const body = {
      ...modelRequest(ID),
      messages: [
        {
          role: 'user',
          content: [
            media('image', 'image/png'),
            media('image', 'image/png'),
            media('document', 'application/pdf'),
          ],
        },
      ],
    };
    await through(folder, '/v1/messages', body);
    expect(requestLines(folder)[0]).toMatchObject({ images: 2, documents: 1 });
  });

  test('writes a start and a stop line (5)', async () => {
    const folder = await dataFolder();
    const { stop } = await serving(folder);
    await stop();
    const events = linesOf(folder.dir).filter((line) => line.event !== undefined);
    expect(events).toEqual([
      {
        time: expect.any(String) as unknown,
        event: 'start',
        version: 'test',
        pid: process.pid,
        detectors: ['pattern:customer-id', 'builtin:own-key'],
      },
      { time: expect.any(String) as unknown, event: 'stop' },
    ]);
  });

  /** A CONNECT through the proxy to an echo server on localhost, which it doesn't intercept. */
  async function tunnelTo(folder: Folder): Promise<string> {
    const echo = net.createServer((socket) => socket.pipe(socket));
    await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve));
    CLEANUP.push(() => new Promise((resolve) => echo.close(resolve)));
    const port = (echo.address() as net.AddressInfo).port;
    const raw = net.connect(folder.port, '127.0.0.1');
    CLEANUP.push(() => raw.destroy());
    raw.write(connectTo('127.0.0.1', port));
    const answer = await new Promise<string>((resolve) => {
      raw.once('data', (chunk: Buffer) => {
        resolve(chunk.toString());
      });
    });
    return `${answer.split('\r\n')[0] ?? ''} ${String(port)}`;
  }

  test('writes a tunneled line for a host it does not intercept (6)', async () => {
    const folder = await dataFolder();
    await serving(folder);
    const [status, port] = (await tunnelTo(folder)).split(/ (?=\d+$)/);
    expect(status).toBe('HTTP/1.1 200 Connection Established');
    expect(requestLines(folder)).toEqual([
      {
        time: expect.any(String) as unknown,
        action: 'tunneled',
        host: '127.0.0.1',
        port: Number(port),
      },
    ]);
  });

  test('blocks the request and refuses the tunnel when it cannot write, then recovers (8)', async () => {
    // Arrange: a running proxy whose audit file is then replaced by a folder.
    const folder = await dataFolder();
    await serving(folder);
    rmSync(join(folder.dir, AUDIT_FILE));
    mkdirSync(join(folder.dir, AUDIT_FILE));

    // Act
    const refused = await through(folder, '/v1/messages', modelRequest(ID));
    const tunnel = await tunnelTo(folder);
    rmSync(join(folder.dir, AUDIT_FILE), { recursive: true });
    const recovered = await through(folder, '/v1/messages', modelRequest(ID));

    // Assert: nothing reached the upstream until the file was writable again.
    expect(refused.reply.statusCode).toBe(400);
    expect(refused.body.toString()).toContain("the audit log can't be written (EISDIR)");
    expect(tunnel).toMatch(/^HTTP\/1\.1 502 Bad Gateway/);
    expect(recovered.reply.statusCode).toBe(200);
    expect(folder.up.seen).toHaveLength(1);
    expect(
      folder.lines.filter((line) => line.includes("the audit log can't be written")),
    ).toHaveLength(2);
  });

  test('refuses to start when its first line cannot be written (8)', async () => {
    const folder = await dataFolder();
    mkdirSync(join(folder.dir, AUDIT_FILE));
    await expect(serve(folder.dir, folder.deps)).rejects.toThrow(
      "the audit log can't be written (EISDIR)",
    );
  });

  test.each([
    { args: ['serve', '--agent'], perRequest: 0 },
    { args: ['serve'], perRequest: 1 },
  ])('$args: per-request lines on stderr: $perRequest (9)', async ({ args, perRequest }) => {
    // Arrange: amygdala serve, its stop handed to the test instead of the process.
    const folder = await dataFolder();
    let stop: () => void = () => undefined;
    let outcome: Promise<unknown> = Promise.resolve();
    await new Promise<void>((resolve) => {
      outcome = main(
        args,
        mainDeps(folder, (signals, handler) => {
          stop = handler;
          resolve();
        }),
      );
    });

    // Act
    await through(folder, '/v1/messages', modelRequest(ID));
    stop();
    await outcome;

    // Assert: the audit file has the request either way; stderr only in a terminal.
    expect(folder.lines.filter((line) => line.includes(' tokenized '))).toHaveLength(perRequest);
    expect(requestLines(folder)).toHaveLength(1);
  });
});
