// The wire test's recorder (#69): it stands in for the hosts Claude Code talks to, saves every
// request it decrypts, then forwards it to the real host. It imports only node: modules, so it
// shares no code with amygdala, whose output it checks.
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { join } from 'node:path';
import { pipeline, type Duplex } from 'node:stream';
import tls from 'node:tls';

export interface RecorderOptions {
  /** Where requests are saved: an empty folder only the user can read. */
  readonly dir: string;
  readonly certPem: string;
  readonly keyPem: string;
  /** Decrypted and saved; a CONNECT to any other host is tunneled, its name alone saved. */
  readonly hosts: readonly string[];
  /** Where a saved request for `host` goes: the real host when run, a local upstream in tests. */
  readonly upstream: (host: string) => Upstream;
}

export interface Upstream {
  readonly host: string;
  readonly port: number;
  /** What its certificate must chain to. */
  readonly ca: readonly string[];
}

export interface Recorder {
  /** Takes CONNECT, as HTTPS_PROXY sends it. */
  readonly proxyPort: number;
  /** Takes TLS straight, as amygdala's forwarder sends it. */
  readonly directPort: number;
  close(): Promise<void>;
}

/** One saved request, as the search reads it. */
export interface Saved {
  readonly n: number;
  readonly method: string;
  readonly host: string;
  readonly url: string;
  readonly headers: readonly (readonly [string, string])[];
  readonly body: Buffer;
}

export const TUNNELED_FILE = 'tunneled.txt';
const LISTEN_HOST = '127.0.0.1';
const NAME_DIGITS = 4;
const FILE_MODE = 0o600;
const ESTABLISHED = 'HTTP/1.1 200 Connection Established\r\n\r\n';
const BAD_GATEWAY = 502;
// They describe one connection, so they never cross it.
const HOP_BY_HOP = new Set(['connection', 'proxy-connection', 'keep-alive', 'transfer-encoding']);

const fileOf = (n: number, suffix: string) => `${String(n).padStart(NAME_DIGITS, '0')}${suffix}`;

/** `raw` (name, value, name, value...) as pairs. */
function pairsOf(raw: readonly string[]): [string, string][] {
  const pairs: [string, string][] = [];
  for (let at = 0; at + 1 < raw.length; at += 2) pairs.push([String(raw[at]), String(raw[at + 1])]);
  return pairs;
}

const withoutHopByHop = (pairs: readonly (readonly [string, string])[]) =>
  pairs.filter(([name]) => !HOP_BY_HOP.has(name.toLowerCase())).flat();

const listen = (server: net.Server) =>
  new Promise<number>((resolve) => {
    server.listen(0, LISTEN_HOST, () => {
      resolve((server.address() as net.AddressInfo).port);
    });
  });

export async function startRecorder(options: RecorderOptions): Promise<Recorder> {
  const hosts = new Set(options.hosts.map((host) => host.toLowerCase()));
  const open = new Set<Duplex>();
  const track = (socket: Duplex) => {
    open.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => open.delete(socket));
  };
  let count = 0;

  const save = (request: http.IncomingMessage, n: number, body: Buffer) => {
    const sni = (request.socket as tls.TLSSocket).servername;
    const saved = {
      n,
      method: String(request.method),
      host: typeof sni === 'string' ? sni : String(request.headers.host),
      url: String(request.url),
      headers: pairsOf(request.rawHeaders),
    };
    writeFileSync(join(options.dir, fileOf(n, '.body')), body, { mode: FILE_MODE });
    writeFileSync(join(options.dir, fileOf(n, '.json')), JSON.stringify(saved), {
      mode: FILE_MODE,
    });
    return saved;
  };

  const web = http.createServer((request, response) => {
    count += 1;
    const n = count;
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      const saved = save(request, n, body);
      const to = options.upstream(saved.host);
      const upstream = https.request({
        host: to.host,
        port: to.port,
        servername: saved.host,
        ca: [...to.ca],
        method: saved.method,
        path: saved.url,
        headers: withoutHopByHop(saved.headers),
      });
      upstream.on('response', (reply) => {
        // A client gone before the upstream answered (a claude -p that exited between turns,
        // #120): drop the reply, since piping into a destroyed response throws and would end the
        // recorder. Checked when the reply arrives, so no ordering of close events can slip past.
        if (response.destroyed) {
          reply.resume();
          return;
        }
        response.writeHead(Number(reply.statusCode), withoutHopByHop(pairsOf(reply.rawHeaders)));
        pipeline(reply, response, () => undefined);
      });
      // Defensive, untested: once the reply has started, a failure reaches the client through
      // pipeline (measured on Node 24), so headers already sent here should not happen.
      upstream.on('error', () => {
        if (response.headersSent) response.destroy();
        else response.writeHead(BAD_GATEWAY).end();
      });
      upstream.end(body);
    });
  });

  const secure = { key: options.keyPem, cert: options.certPem, ALPNProtocols: ['http/1.1'] };
  const context = tls.createSecureContext(secure);
  const direct = tls.createServer(secure, (socket) => {
    track(socket);
    web.emit('connection', socket);
  });
  const proxy = http.createServer((request, response) => {
    response.writeHead(405, { allow: 'CONNECT' }).end();
  });
  proxy.on('connect', (request: http.IncomingMessage, client: Duplex, head: Buffer) => {
    track(client);
    const [host = '', port = ''] = String(request.url).toLowerCase().split(':');
    if (hosts.has(host)) {
      client.write(ESTABLISHED);
      // Bytes that came with the CONNECT belong to the TLS stream; an empty head changes nothing.
      client.unshift(head);
      const socket = new tls.TLSSocket(client, { isServer: true, secureContext: context });
      track(socket);
      web.emit('connection', socket);
      return;
    }
    appendFileSync(join(options.dir, TUNNELED_FILE), `${host}\n`, { mode: FILE_MODE });
    const upstream = net.connect(Number(port), host, () => {
      client.write(ESTABLISHED);
      upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    track(upstream);
    upstream.on('close', () => client.destroy());
    client.on('close', () => upstream.destroy());
  });

  const proxyPort = await listen(proxy);
  const directPort = await listen(direct);
  return {
    proxyPort,
    directPort,
    close: async () => {
      for (const socket of open) socket.destroy();
      await Promise.all(
        [proxy, direct].map((server) => new Promise((resolve) => server.close(resolve))),
      );
    },
  };
}

const isSaved = (value: unknown): value is Omit<Saved, 'body'> =>
  typeof value === 'object' &&
  value !== null &&
  'n' in value &&
  typeof value.n === 'number' &&
  'method' in value &&
  typeof value.method === 'string' &&
  'host' in value &&
  typeof value.host === 'string' &&
  'url' in value &&
  typeof value.url === 'string' &&
  'headers' in value &&
  Array.isArray(value.headers) &&
  value.headers.every(
    (pair: unknown) =>
      Array.isArray(pair) &&
      pair.length === 2 &&
      pair.every((part: unknown) => typeof part === 'string'),
  );

/** What a recorder saved in `dir`: its requests in order, and the hosts it tunneled. */
export function readRecording(dir: string): { requests: Saved[]; tunneled: string[] } {
  const requests = readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => {
      const meta: unknown = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      if (!isSaved(meta)) throw new Error(`${name} is not a saved request`);
      return { ...meta, body: readFileSync(join(dir, name.replace(/\.json$/, '.body'))) };
    });
  const file = join(dir, TUNNELED_FILE);
  const tunneled = existsSync(file)
    ? [
        ...new Set(
          readFileSync(file, 'utf8')
            .split('\n')
            .filter((host) => host !== ''),
        ),
      ]
    : [];
  return { requests, tunneled };
}
