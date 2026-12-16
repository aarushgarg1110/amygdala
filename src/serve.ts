import { chmodSync, rmSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { openAudit } from './audit.ts';
import { loadCertificates } from './cert-store.ts';
import { type Config, loadConfig } from './config.ts';
import {
  CONTROL_SOCKET,
  type ControlRequest,
  MAX_CONTROL_BYTES,
  parseRequest,
  refusal,
} from './control.ts';
import { OWN_KEY_DETECTOR } from './engine/detectors/own-key.ts';
import { isRecord } from './engine/stream.ts';
import { createInterceptor, forwarder, type Forward } from './intercept.ts';
import { loadKey } from './key.ts';
import type { SecretStore, Unlock } from './keychain.ts';
import { removeList, writeList } from './molecules/denylist.ts';
import { prepareSmiles, type PreparedSmiles } from './molecules/prepare.ts';
import { sessionNote } from './note.ts';
import { createSecretDetector } from './secrets/detector.ts';
import { readSecrets, SecretsError } from './secrets/read.ts';
import { KeychainSecrets, SecretReadError, type SecretSource } from './secrets/source.ts';
import type { RDKitModule } from './molecules/rdkit.ts';
import type { SmilesMode } from './molecules/smiles.ts';
import { LISTEN_HOST, startProxy, type Proxy } from './proxy.ts';
import { createScrubber, type Decision } from './scrub.ts';
import { NOT_BUILT } from './touchid.ts';
import { tunnelRecorder } from './vendors.ts';
import { visionOps, type VisionOps } from './vision.ts';
import { createWatchHub, MAX_WATCH_HISTORY_BYTES, MAX_WATCH_HISTORY_EVENTS } from './watch.ts';

export { CONTROL_SOCKET } from './control.ts';
// Owner only: the socket will carry what `watch` shows, which is the user's whole conversation.
const SOCKET_MODE = 0o600;
const STATUS_REQUEST = 'status\n';
const NEWLINE = 0x0a;
// What the socket answers before the proxy is up (the key may still be waiting for a password).
const NOT_YET = '{"running":false}';

/** `serve` can't start; the message says why and what to do. */
export class ServeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ServeError';
  }
}

/** What a running `serve` reports over its control socket. */
export interface Status {
  readonly running: true;
  readonly version: string;
  readonly pid: number;
  readonly port: number;
  readonly startedAt: string;
  readonly detectors: readonly string[];
  /** The smiles detector's mode and denylist size, when one is configured (3.6). */
  readonly structures?: { readonly mode: SmilesMode; readonly denylist: number };
  /** How many Keychain secrets the secret detector holds, when one is configured; never names. */
  readonly secrets?: number;
  /** How the key was unlocked, when the store can tell (decision 47). */
  readonly unlock?: Unlock;
  /** Tunnels to Anthropic hosts that aren't intercepted, by host: traffic nothing scanned (#152). */
  readonly unscanned?: Readonly<Record<string, number>>;
  readonly requests: Readonly<Record<Decision['action'], number>>;
  readonly hits: Readonly<Record<string, number>>;
}

const isStatus = (value: unknown): value is Status =>
  isRecord(value) &&
  value.running === true &&
  typeof value.pid === 'number' &&
  typeof value.port === 'number';

/** The start log's line when Touch ID couldn't unlock the key and the Keychain did (decision 47). */
export function fallbackLine(why: string): string {
  const advice =
    why === NOT_BUILT
      ? 'run `npm run add-touchid`'
      : 'run `amygdala key touch-id` to make a new one';
  return `the Touch ID key can't be used here (${why}): unlocked with the Keychain password; ${advice}`;
}

/** The status field for tunnelled vendor hosts, left out when there are none. */
const unscannedOf = (counts: Readonly<Record<string, number>>) =>
  Object.keys(counts).length === 0 ? {} : { unscanned: counts };

export interface ServeDeps {
  /** The main key's store: reading it shows the password dialog (Q15). */
  readonly store: SecretStore;
  readonly tlsKeys: SecretStore;
  readonly version: string;
  /** Receives the start, errors and, unless `logRequests` is false, one line per request; never a value. */
  readonly log: (line: string) => void;
  /** Off under the LaunchAgent, where the audit file holds the per-request lines (B4). */
  readonly logRequests?: boolean;
  /** Where requests go once scrubbed: the real hosts unless a test points them elsewhere. */
  readonly forward?: Forward;
  readonly now?: () => Date;
  /** Loads RDKit for a smiles detector: the molecules folder unless a test says otherwise. */
  readonly loadRDKit?: () => Promise<RDKitModule>;
  /** Where a secret detector reads its items: the Keychain unless a test says otherwise. */
  readonly secrets?: SecretSource;
  /** Local Vision + PDFKit helper; probed from `vision/amygdala-vision` unless a test overrides it. */
  readonly vision?: VisionOps;
}

export interface Running {
  readonly port: number;
  readonly socket: string;
  /** Stops the proxy and removes the control socket. */
  close(): Promise<void>;
}

/** The running `serve` for `dir`, or undefined; a socket left by a crash is removed. */
export async function queryStatus(dir: string): Promise<Status | undefined> {
  const socket = join(dir, CONTROL_SOCKET);
  const reply = await new Promise<string | undefined>((resolve, reject) => {
    const client = net.connect(socket);
    let text = '';
    client.on('connect', () => client.end(STATUS_REQUEST));
    client.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
    client.on('end', () => {
      resolve(text);
    });
    client.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') resolve(undefined);
      else if (error.code === 'ECONNREFUSED') {
        // The file is there but nothing listens: the last `serve` died without cleaning up.
        rmSync(socket, { force: true });
        resolve(undefined);
      } else reject(error);
    });
  });
  if (reply === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply);
  } catch {
    // Something else answers on the path: it isn't a serve, whatever it is.
    return undefined;
  }
  return isStatus(parsed) ? parsed : undefined;
}

const listen = (server: net.Server, at: net.ListenOptions) =>
  new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(at, () => {
      server.off('error', reject);
      resolve();
    });
  });

const closed = (server: net.Server) =>
  new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });

/** Closes the control socket, ending any client still attached, so a stop never waits on one. */
async function release(control: net.Server, clients: Set<net.Socket>, socket: string) {
  for (const client of clients) client.destroy();
  await closed(control);
  rmSync(socket, { force: true });
}

/**
 * Takes the control socket, which doubles as the data folder's lock: a live `serve` there means
 * already running; a socket left by a crash is removed and taken.
 */
async function claim(control: net.Server, socket: string, dir: string): Promise<void> {
  try {
    await listen(control, { path: socket });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    const other = await queryStatus(dir);
    if (other !== undefined) {
      throw new ServeError(
        `already running for ${dir} (pid ${String(other.pid)}): amygdala status`,
      );
    }
    // queryStatus removed a stale socket; anything still holding the path makes this throw.
    await listen(control, { path: socket });
  }
  chmodSync(socket, SOCKET_MODE);
}

/** Resolves when `port` on the listen address can be bound, so the key is read only if it is. */
export async function portFree(port: number): Promise<void> {
  const probe = net.createServer();
  try {
    await listen(probe, { port, host: LISTEN_HOST });
  } catch (error) {
    throw new ServeError(
      `cannot listen on port ${String(port)} (${(error as Error).message}): stop what holds it or set [proxy] port`,
    );
  }
  await closed(probe);
}

/** One line per request: what happened, never what it held (paths carry placeholders). */
export function logLine(decision: Decision, at: Date): string {
  const hits = Object.entries(decision.hits)
    .map(([name, count]) => ` ${name}=${String(count)}`)
    .join('');
  const stripped =
    decision.stripped === undefined
      ? ''
      : [
          decision.stripped.images > 0
            ? ` stripped_images=${String(decision.stripped.images)}`
            : '',
          decision.stripped.documents > 0
            ? ` stripped_documents=${String(decision.stripped.documents)}`
            : '',
        ].join('');
  const redacted =
    decision.redacted === undefined
      ? ''
      : ` redacted_images=${String(decision.redacted.images)}(${String(decision.redacted.boxes)})`;
  const extracted =
    decision.extracted === undefined
      ? ''
      : ` extracted_documents=${String(decision.extracted.documents)}`;
  const thread = decision.thread ? ' thread' : '';
  const reason = decision.reason === undefined ? '' : ` (${decision.reason})`;
  return `${at.toISOString()} ${decision.action} ${decision.host} ${decision.method} ${decision.path}${hits}${stripped}${redacted}${extracted}${thread}${reason}`;
}

/** A decision as one audit line: what happened, never what the request held. */
const auditEntry = (decision: Decision, at: Date) => ({
  time: at.toISOString(),
  action: decision.action,
  host: decision.host,
  method: decision.method,
  path: decision.path,
  hits: decision.hits,
  images: decision.images,
  documents: decision.documents,
  ...(decision.stripped === undefined ? {} : { stripped: decision.stripped }),
  ...(decision.redacted === undefined ? {} : { redacted: decision.redacted }),
  ...(decision.extracted === undefined ? {} : { extracted: decision.extracted }),
  thread: decision.thread,
  ...(decision.reason === undefined ? {} : { reason: decision.reason }),
});

type DenylistRequest = Exclude<
  ControlRequest,
  { op: 'status' } | { op: 'secrets-reload' } | { op: 'watch' }
>;
type DenylistChange = (request: DenylistRequest) => object;

/**
 * Writes or removes a list with the key this serve holds, then swaps the lists in use, so a change
 * needs no Keychain dialog and takes effect on the next request (#106). Answers counts only.
 */
function denylistChanger(
  dir: string,
  config: Config,
  smiles: PreparedSmiles | undefined,
  key: Uint8Array,
  done: (entry: Readonly<Record<string, unknown>>) => void,
  now: () => Date,
): DenylistChange {
  return (request) => {
    if (config.smiles === undefined || smiles === undefined) {
      return refusal('the running proxy has no smiles detector: amygdala stop && amygdala start');
    }
    try {
      const changed =
        request.op === 'denylist-remove'
          ? { keys: removeList(dir, config.smiles.name, request.name) }
          : writeList(
              dir,
              config.smiles.name,
              request.name,
              { key, blocks: new Set(request.blocks), rows: request.rows },
              now(),
              request.op === 'denylist-append' ? 'append' : 'replace',
            );
      const listed = smiles.reload(key);
      done({ op: request.op, name: request.name, ...changed, listed });
      return { ok: true, ...changed, listed };
    } catch (error) {
      // Every error here is a list's own refusal or a file-system error: each names a file at
      // most, never a value, so its message is safe to send back.
      return refusal((error as Error).message);
    }
  };
}

/**
 * The proxy for the data folder `dir`, in this process. The control socket is taken first, as
 * the folder's lock; then the port is checked; the key comes last, so the password dialog appears
 * only when the start can succeed. The key is read once.
 */
export async function serve(dir: string, deps: ServeDeps): Promise<Running> {
  const now = deps.now ?? (() => new Date());
  const config = loadConfig(dir);
  const certs = loadCertificates(dir, deps.tlsKeys);
  const requests = { forwarded: 0, tokenized: 0, blocked: 0 };
  // Known once the key is read, since the smiles detector matches its denylist with the key.
  let detectorNames: readonly string[] = [];
  let prepared: PreparedSmiles | undefined;
  let secretCount: number | undefined;
  let unlock: Unlock | undefined;
  let reload: () => object;
  let change: DenylistChange;
  const audit = openAudit(dir);
  // A line that can't be written is said on stderr, then thrown: what it describes mustn't happen.
  const record = (entry: Readonly<Record<string, unknown>>) => {
    try {
      audit.write(entry);
    } catch (error) {
      deps.log(`${now().toISOString()} ${(error as Error).message}`);
      throw error;
    }
  };
  const hits: Record<string, number> = {};
  const tunnels = tunnelRecorder(record, deps.log, now);
  const watchHub = createWatchHub({
    maxHistoryBytes: MAX_WATCH_HISTORY_BYTES,
    maxHistoryEvents: MAX_WATCH_HISTORY_EVENTS,
  });
  // Filled in once the proxy is up; until then the socket answers NOT_YET.
  const live: {
    running?: { status: () => Status; change: DenylistChange; reload: () => object };
  } = {};
  const answer = (request: Exclude<ControlRequest, { op: 'watch' }>): string => {
    if (live.running === undefined) return NOT_YET;
    const { status, change, reload } = live.running;
    if (request.op === 'status') return JSON.stringify(status());
    return JSON.stringify(request.op === 'secrets-reload' ? reload() : change(request));
  };
  const clients = new Set<net.Socket>();
  // Defensive, untested: a query racing a start gets NOT_YET, and a client error never crashes.
  const control = net.createServer((client) => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
    client.on('error', () => client.destroy());
    // One request per connection: its first line, answered once (except `watch`, which stays open).
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer) => {
      const end = chunk.indexOf(NEWLINE);
      const line = end < 0 ? chunk : chunk.subarray(0, end);
      size += line.length;
      if (size <= MAX_CONTROL_BYTES) chunks.push(line);
      if (end < 0 && size <= MAX_CONTROL_BYTES) return;
      client.off('data', onData);
      if (size > MAX_CONTROL_BYTES) {
        client.end(JSON.stringify(refusal(`a request over ${String(MAX_CONTROL_BYTES)} bytes`)));
        return;
      }
      const request = parseRequest(Buffer.concat(chunks).toString('utf8'));
      if ('error' in request) {
        client.end(JSON.stringify(request));
        return;
      }
      if (request.op === 'watch') {
        if (live.running === undefined) {
          client.end(NOT_YET);
          return;
        }
        const { port: livePort, pid } = live.running.status();
        client.write(`${JSON.stringify({ ok: true, watching: true, port: livePort, pid })}\n`);
        const replay = watchHub.snapshot({
          ...(request.sinceMs === undefined ? {} : { sinceMs: request.sinceMs }),
          ...(request.last === undefined ? {} : { last: request.last }),
        });
        for (const entry of replay) client.write(entry);
        if (request.follow === false) {
          client.end();
          return;
        }
        watchHub.add(client);
        return;
      }
      client.end(answer(request));
    };
    client.on('data', onData);
  });
  const socket = join(dir, CONTROL_SOCKET);
  await claim(control, socket, dir);

  let proxy: Proxy;
  try {
    await portFree(config.port);
    // RDKit and the denylist load before the key, so a start that can't succeed asks no password.
    const smiles =
      config.smiles === undefined
        ? undefined
        : await prepareSmiles(dir, config.smiles, deps.loadRDKit);
    // Secrets too, so a start refused for one of them asks no password (decision 46).
    const source = deps.secrets ?? new KeychainSecrets();
    let secrets =
      config.secret === undefined ? undefined : readSecrets(source, config.secret.servicePrefix);
    let secretRevision = 0;
    const key = loadKey(dir, deps.store);
    unlock = deps.store.unlockOf?.(dir);
    if (unlock?.via === 'keychain' && unlock.fallback !== undefined) {
      deps.log(fallbackLine(unlock.fallback));
    }
    const detectors = [
      ...config.detectors,
      ...(smiles === undefined ? [] : smiles.detectors(key)),
      ...(config.secret === undefined || secrets === undefined
        ? []
        : [
            createSecretDetector({
              name: config.secret.name,
              prefix: config.secret.prefix,
              secrets: () => secrets ?? [],
              revision: () => secretRevision,
            }),
          ]),
    ];
    secretCount = secrets?.length;
    // Reads the items again with no key read, and swaps them in at once (#134); a refused read
    // keeps the secrets in use, and its message names an item at most, never a value.
    reload = () => {
      if (config.secret === undefined) {
        return refusal('the running proxy has no secret detector: amygdala stop && amygdala start');
      }
      try {
        const next = readSecrets(source, config.secret.servicePrefix);
        secrets = next;
        secretRevision += 1;
        secretCount = next.length;
        record({ time: now().toISOString(), event: 'secrets', secrets: next.length });
        return { ok: true, secrets: next.length };
      } catch (error) {
        if (!(error instanceof SecretsError || error instanceof SecretReadError)) throw error;
        return refusal(error.message);
      }
    };
    detectorNames = [...detectors.map((detector) => detector.name), OWN_KEY_DETECTOR];
    prepared = smiles;
    const changed = (entry: Readonly<Record<string, unknown>>) => {
      record({ time: now().toISOString(), event: 'denylist', ...entry });
    };
    change = denylistChanger(dir, config, smiles, key, changed, now);
    record({
      time: now().toISOString(),
      event: 'start',
      version: deps.version,
      pid: process.pid,
      detectors: detectorNames,
    });
    const visionCandidate = deps.vision ?? visionOps();
    const vision = visionCandidate.available() ? visionCandidate : undefined;
    const handler = createScrubber({
      key,
      detectors,
      trust: config.trust,
      media: config.media,
      mediaExplicit: config.mediaExplicit,
      ...(vision === undefined ? {} : { vision }),
      sessionNote: sessionNote(config),
      forward: deps.forward ?? forwarder(),
      watch: watchHub,
      now,
      report: (decision) => {
        const at = now();
        record(auditEntry(decision, at));
        requests[decision.action] += 1;
        for (const [name, count] of Object.entries(decision.hits)) {
          hits[name] = (hits[name] ?? 0) + count;
        }
        if (deps.logRequests !== false) deps.log(logLine(decision, at));
      },
    });
    proxy = await startProxy({
      port: config.port,
      interceptHosts: config.interceptHosts,
      intercept: createInterceptor({ keyPem: certs.keyPem, certPem: certs.certPem, handler }),
      onTunnel: tunnels.onTunnel,
    });
  } catch (error) {
    // Nothing may stay listening after a refused start, the lock included.
    await release(control, clients, socket);
    throw error;
  }

  const startedAt = now().toISOString();
  const { port } = proxy;
  const smilesNow = prepared;
  const status = (): Status => ({
    running: true,
    version: deps.version,
    pid: process.pid,
    port,
    startedAt,
    detectors: detectorNames,
    ...(smilesNow === undefined
      ? {}
      : { structures: { mode: smilesNow.mode, denylist: smilesNow.entries() } }),
    ...(secretCount === undefined ? {} : { secrets: secretCount }),
    ...(unlock === undefined ? {} : { unlock }),
    requests,
    hits,
    ...unscannedOf(tunnels.unscanned()),
  });
  live.running = { status, change, reload };
  deps.log(
    `${startedAt} listening on ${LISTEN_HOST}:${String(port)} for ${dir} (pid ${String(process.pid)})`,
  );
  return {
    port,
    socket,
    close: async () => {
      await proxy.close();
      try {
        record({ time: now().toISOString(), event: 'stop' });
      } catch {
        // Already said on stderr; a stop must still complete.
      }
      watchHub.closeAll();
      await release(control, clients, socket);
    },
  };
}
