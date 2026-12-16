import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { AgentError, start, stop, type AgentDeps } from './agent.ts';
import { AuditError } from './audit.ts';
import { CertificateError } from './cert-store.ts';
import { MintError, OpensslMinter } from './certs.ts';
import { ConfigError, loadConfig } from './config.ts';
import { ControlError, controlRequest } from './control.ts';
import { dataDir, init, InitError, type InitDeps } from './init.ts';
import type { Forward } from './intercept.ts';
import { KeyError, loadKey } from './key.ts';
import { KeychainError, MacKeychain, tlsKeyStore, type SecretStore } from './keychain.ts';
import { DenylistError } from './molecules/denylist.ts';
import { addList, ImportError, listLists, removeNamed } from './molecules/import.ts';
import { SmilesError } from './molecules/prepare.ts';
import type { RDKitModule } from './molecules/rdkit.ts';
import { FORMATS, formatOf, InputError, type Format } from './molecules/rows.ts';
import { sessionNote } from './note.ts';
import { PROVIDERS, providerById } from './providers/registry.ts';
import { runProcess } from './process.ts';
import { refusingFunction, SHELLS, setupLine, shellFunction } from './shell.ts';
import { queryStatus, serve, ServeError, type Running, type Status } from './serve.ts';
import { TouchIdError, touchIdOps } from './touchid.ts';
import { TOUCHID_FILE, TouchIdStore } from './touchid-store.ts';
import { parseDurationMs, watchStream } from './watch.ts';

/** What a command prints and the code it exits with; the entry point does the writing. */
export interface Outcome {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** What commands reach outside themselves through, so tests can hand in their own. */
export interface Deps extends InitDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The Keychain item itself, which `key touch-id` wraps (the store reads through Touch ID). */
  readonly keychain?: SecretStore;
}

const realDeps = (): Deps => {
  const keychain = new MacKeychain();
  const touchId = touchIdOps();
  return {
    env: process.env,
    store: new TouchIdStore(keychain, touchId),
    keychain,
    touchId,
    tlsKeys: tlsKeyStore(),
    minter: new OpensslMinter(),
  };
};

/** What the long-running commands reach outside themselves through, as well. */
export interface MainDeps extends Deps {
  /** `serve`'s lines as they happen (stderr), not collected into the outcome. */
  readonly log: (line: string) => void;
  /** Calls `stop` on the first of `signals`. */
  readonly onSignals: (signals: readonly NodeJS.Signals[], stop: () => void) => void;
  readonly forward?: Forward;
  /** What start and stop drive launchd with, and what the agent runs. */
  readonly launch: Omit<AgentDeps, 'store' | 'tlsKeys'>;
  /** All of standard input, for `denylist add -`. */
  readonly readStdin: () => Promise<string>;
  readonly loadRDKit?: () => Promise<RDKitModule>;
  readonly now?: () => Date;
  /** Streaming stdout sink for `watch`; defaults to process.stdout.write. */
  readonly stdoutWrite?: (text: string) => void;
  /** Whether stdout is an interactive TTY (controls default ANSI color in `watch`). */
  readonly isTTY?: boolean;
}

/** serve's lines go to stderr as they happen. */
export const stderrLine: MainDeps['log'] = (line) => {
  process.stderr.write(`${line}\n`);
};

/** The process's own signals; each handler runs once. */
export const processSignals: MainDeps['onSignals'] = (signals, stop) => {
  for (const signal of signals) process.once(signal, stop);
};

const realMainDeps = (): MainDeps => ({
  ...realDeps(),
  log: stderrLine,
  onSignals: processSignals,
  launch: {
    run: runProcess,
    uid: userInfo().uid,
    home: homedir(),
    // The agent runs the same node and entry point that ran start.
    node: process.execPath,
    entry: resolve(String(process.argv[1])),
  },
  readStdin: text.bind(undefined, process.stdin),
});

const REFUSALS = [
  InitError,
  KeychainError,
  ConfigError,
  MintError,
  CertificateError,
  KeyError,
  ServeError,
  AgentError,
  AuditError,
  SmilesError,
  DenylistError,
  InputError,
  ImportError,
  ControlError,
  TouchIdError,
];

/**
 * The message of an error a command reports as a refusal (a missing key, a taken port, a
 * file-system refusal with a code), or undefined for anything else: a bug, which must crash.
 */
export function refusalOf(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  return REFUSALS.some((kind) => error instanceof kind) || 'code' in error
    ? error.message
    : undefined;
}

const USAGE = `Usage: amygdala <command>

Keeps confidential strings out of what Claude Code and Antigravity CLI (agy) send upstream.

Commands:
  init       Create the data folder, its key in the Keychain (and under Touch ID once
             npm run add-touchid has built it) and a default config
  start      Turn the proxy on now and at every login (a macOS LaunchAgent)
  stop       Turn it off now and at login
  status     Say whether the proxy is running, and what it has seen
  watch      Stream live scrubbed outbound requests and pre-restore replies from the running proxy
             [--provider claude|agy] [--model-only] [--all] [--no-color]
  serve      Run the proxy in this terminal until Ctrl-C (start runs this for you)
  shell-init Print the claude and agy functions for zsh or bash; add this line to ~/.zshrc:
             ${setupLine('zsh')}
  note       Print what a protected session is told about its placeholders (claude runs it)
  denylist   The structures denylist mode protects, as keyed hashes only:
             add <file | -> [--name N] [--format smi|csv|tsv|sdf] [--column C] [--skip-bad]
                 [--replace]   adds to list N; --replace swaps the whole list
             list
             remove <name>
  secrets    reload    read the Keychain secrets again, with the proxy running
  key        touch-id  unlock the key with Touch ID; the Keychain item stays the backup
             password  unlock it with the Keychain password again

Options:
  --help     Show this help
  --version  Show the version
`;

const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;
/** `status` with nothing running, so a script can tell it from a failure. */
export const EXIT_NOT_RUNNING = 3;

type ReadFile = (url: URL) => string;

/** The version in package.json, which sits one level above both src/ and dist/. */
export function packageVersion(read: ReadFile = (url) => readFileSync(url, 'utf8')): string {
  const manifest: unknown = JSON.parse(read(new URL('../package.json', import.meta.url)));
  if (
    typeof manifest === 'object' &&
    manifest !== null &&
    'version' in manifest &&
    typeof manifest.version === 'string'
  ) {
    return manifest.version;
  }
  throw new Error('package.json has no string "version" field');
}

export function run(args: readonly string[], deps: Deps = realDeps()): Outcome {
  const [command, ...rest] = args;
  if (command === undefined || command === '--help') {
    return { exitCode: 0, stdout: USAGE, stderr: '' };
  }
  if (command === '--version') {
    return { exitCode: 0, stdout: `${packageVersion()}\n`, stderr: '' };
  }
  if (command === 'init') return runInit(rest, deps);
  if (command === 'note') return runNote(rest, deps);
  if (command === 'key') return runKey(rest, deps);
  return {
    exitCode: EXIT_USAGE,
    stdout: '',
    stderr: `amygdala: unknown command "${command}". Run amygdala --help.\n`,
  };
}

const unknownOption = (command: string, option: string): Outcome => ({
  exitCode: EXIT_USAGE,
  stdout: '',
  stderr: `amygdala ${command}: unknown option "${option}". Run amygdala --help.\n`,
});

/** Every command, the long-running ones included; `run` keeps the ones that return at once. */
export async function main(
  args: readonly string[],
  deps: MainDeps = realMainDeps(),
): Promise<Outcome> {
  const [command, ...rest] = args;
  if (command === 'serve') return runServe(rest, deps);
  if (command === 'status') return runStatus(rest, deps);
  if (command === 'watch') return runWatch(rest, deps);
  if (command === 'start') return runStart(rest, deps);
  if (command === 'stop') return runStop(rest, deps);
  if (command === 'shell-init') return runShellInit(rest, deps);
  if (command === 'denylist') return runDenylist(rest, deps);
  if (command === 'secrets') return runSecrets(rest, deps);
  return run(args, deps);
}

async function runServe(options: readonly string[], deps: MainDeps): Promise<Outcome> {
  // --agent: run by launchd, where a refusal must exit 0 or KeepAlive restarts it in a loop.
  const [option, extra] = options;
  const agent = option === '--agent';
  if (option !== undefined && !agent) return unknownOption('serve', option);
  if (extra !== undefined) return unknownOption('serve', extra);
  let running: Running;
  try {
    running = await serve(dataDir(deps.env), {
      store: deps.store,
      tlsKeys: deps.tlsKeys,
      version: packageVersion(),
      log: deps.log,
      logRequests: !agent,
      ...(deps.forward === undefined ? {} : { forward: deps.forward }),
    });
  } catch (error) {
    const reason = refusalOf(error);
    if (reason === undefined) throw error;
    return {
      exitCode: agent ? 0 : EXIT_FAILURE,
      stdout: '',
      stderr: `amygdala serve: ${reason}\n`,
    };
  }
  await new Promise<void>((resolve) => {
    deps.onSignals(['SIGTERM', 'SIGINT'], resolve);
  });
  await running.close();
  return { exitCode: 0, stdout: '', stderr: '' };
}

/** What `status` prints for a running proxy. */
const unlockText = (unlock: NonNullable<Status['unlock']>): string => {
  if (unlock.via === 'touch-id') return 'Touch ID';
  return unlock.fallback === undefined
    ? 'Keychain password'
    : `Keychain password (Touch ID unusable: ${unlock.fallback})`;
};

export function formatStatus(status: Status): string {
  const { requests } = status;
  const hits = Object.entries(status.hits).map(([name, count]) => `${name} ${String(count)}`);
  return [
    `running   pid ${String(status.pid)}, port ${String(status.port)}, since ${status.startedAt}, version ${status.version}`,
    ...(status.unlock === undefined ? [] : [`key       ${unlockText(status.unlock)}`]),
    `detectors ${status.detectors.join(', ')}`,
    ...(status.structures === undefined
      ? []
      : [
          status.structures.mode === 'all'
            ? 'molecules all mode: every structure'
            : `molecules denylist mode: ${String(status.structures.denylist)} listed`,
        ]),
    ...(status.secrets === undefined
      ? []
      : [`secrets   ${String(status.secrets)} from the Keychain`]),
    `requests  ${String(requests.tokenized)} tokenized, ${String(requests.forwarded)} forwarded, ${String(requests.blocked)} blocked`,
    `hits      ${hits.length === 0 ? 'none' : hits.join(', ')}`,
    ...(status.unscanned === undefined
      ? []
      : [
          `unscanned ${Object.entries(status.unscanned)
            .map(([host, count]) => `${host} ${String(count)}`)
            .join(
              ', ',
            )}: Anthropic hosts tunnelled unscanned; add them to intercept_hosts and run amygdala init`,
        ]),
    '',
  ].join('\n');
}

async function runStatus(options: readonly string[], deps: MainDeps): Promise<Outcome> {
  const [option] = options;
  if (option !== undefined) return unknownOption('status', option);
  let status: Status | undefined;
  try {
    status = await queryStatus(dataDir(deps.env));
  } catch (error) {
    // Read-only, so any failure is reported rather than thrown: e.g. a file that isn't a socket.
    return {
      exitCode: EXIT_FAILURE,
      stdout: '',
      stderr: `amygdala status: ${(error as Error).message}\n`,
    };
  }
  if (status === undefined) {
    return {
      exitCode: EXIT_NOT_RUNNING,
      stdout: '',
      stderr: 'amygdala: not running: amygdala start\n',
    };
  }
  return { exitCode: 0, stdout: formatStatus(status), stderr: '' };
}

async function runWatch(options: readonly string[], deps: MainDeps): Promise<Outcome> {
  let provider: string | undefined;
  let modelOnly = false;
  let noColor = false;
  let sinceMs: number | undefined;
  let last: number | undefined;
  let follow = true;
  for (let i = 0; i < options.length; i += 1) {
    const arg = options[i] ?? '';
    if (arg === '--model-only') {
      modelOnly = true;
    } else if (arg === '--all') {
      modelOnly = false;
    } else if (arg === '--no-color') {
      noColor = true;
    } else if (arg === '--no-follow') {
      follow = false;
    } else if (arg === '--since' || arg.startsWith('--since=')) {
      const value = arg === '--since' ? options[++i] : arg.slice('--since='.length);
      const durationMs = value === undefined ? undefined : parseDurationMs(value);
      if (durationMs === undefined) {
        return {
          exitCode: EXIT_USAGE,
          stdout: '',
          stderr: `amygdala watch: invalid --since duration "${value ?? ''}" (use e.g. 30s, 5m, 1h)\n`,
        };
      }
      sinceMs = Date.now() - durationMs;
    } else if (arg === '--last' || arg.startsWith('--last=')) {
      const value = arg === '--last' ? options[++i] : arg.slice('--last='.length);
      const parsed = value === undefined || !/^\d+$/.test(value) ? NaN : Number(value);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        return {
          exitCode: EXIT_USAGE,
          stdout: '',
          stderr: `amygdala watch: invalid --last count "${value ?? ''}" (expected a positive integer)\n`,
        };
      }
      last = parsed;
    } else if (arg === '--provider' || arg.startsWith('--provider=')) {
      const value = arg === '--provider' ? options[++i] : arg.slice('--provider='.length);
      if (value === undefined || providerById(value) === undefined) {
        const known = PROVIDERS.map((p) => p.id).join(', ');
        return {
          exitCode: EXIT_USAGE,
          stdout: '',
          stderr: `amygdala watch: unknown provider "${value ?? ''}" (expected one of: ${known})\n`,
        };
      }
      provider = value;
    } else {
      return unknownOption('watch', arg);
    }
  }
  const color = !noColor && deps.env.NO_COLOR === undefined && (deps.isTTY ?? process.stdout.isTTY);
  const write =
    deps.stdoutWrite ??
    ((chunk: string) => {
      process.stdout.write(chunk);
    });
  const outcome = await watchStream(dataDir(deps.env), {
    ...(provider === undefined ? {} : { provider }),
    modelOnly,
    color,
    ...(sinceMs === undefined ? {} : { sinceMs }),
    ...(last === undefined ? {} : { last }),
    follow,
    write,
    onSignals: deps.onSignals,
  });
  if (outcome.ok) return { exitCode: 0, stdout: '', stderr: '' };
  if (outcome.kind === 'not-running') {
    return {
      exitCode: EXIT_NOT_RUNNING,
      stdout: '',
      stderr: 'amygdala: not running: amygdala start\n',
    };
  }
  return {
    exitCode: EXIT_FAILURE,
    stdout: '',
    stderr: `amygdala watch: ${outcome.message}\n`,
  };
}

const agentDeps = (deps: MainDeps): AgentDeps => ({
  ...deps.launch,
  store: deps.store,
  tlsKeys: deps.tlsKeys,
});

async function runStart(options: readonly string[], deps: MainDeps): Promise<Outcome> {
  const [option] = options;
  if (option !== undefined) return unknownOption('start', option);
  try {
    const lines = await start(dataDir(deps.env), agentDeps(deps));
    return { exitCode: 0, stdout: lines.map((line) => `${line}\n`).join(''), stderr: '' };
  } catch (error) {
    const reason = refusalOf(error);
    if (reason === undefined) throw error;
    return { exitCode: EXIT_FAILURE, stdout: '', stderr: `amygdala start: ${reason}\n` };
  }
}

function runStop(options: readonly string[], deps: MainDeps): Outcome {
  const [option] = options;
  if (option !== undefined) return unknownOption('stop', option);
  try {
    const lines = stop(dataDir(deps.env), agentDeps(deps));
    return { exitCode: 0, stdout: lines.map((line) => `${line}\n`).join(''), stderr: '' };
  } catch (error) {
    const reason = refusalOf(error);
    if (reason === undefined) throw error;
    return { exitCode: EXIT_FAILURE, stdout: '', stderr: `amygdala stop: ${reason}\n` };
  }
}

function runShellInit(options: readonly string[], deps: MainDeps): Outcome {
  const [shell, extra] = options;
  if (shell === undefined || !SHELLS.includes(shell)) {
    return {
      exitCode: EXIT_USAGE,
      stdout: '',
      stderr: `amygdala shell-init: name a shell, ${SHELLS.join(' or ')}; in ~/.zshrc: ${setupLine('zsh')}\n`,
    };
  }
  if (extra !== undefined) return unknownOption('shell-init', extra);
  const dir = dataDir(deps.env);
  try {
    const { port, bedrock } = loadConfig(dir);
    const { node, entry } = deps.launch;
    return { exitCode: 0, stdout: shellFunction({ dir, port, node, entry, bedrock }), stderr: '' };
  } catch (error) {
    // It runs at every shell start, where a crash helps no one; and an eval of nothing would leave
    // the plain claude, so a claude that refuses is printed instead.
    const reason = (error as Error).message;
    return {
      exitCode: EXIT_FAILURE,
      stdout: refusingFunction(reason),
      stderr: `amygdala shell-init: ${reason}\n`,
    };
  }
}

/** `note`: what a protected session is told at its start; the claude function's hook runs it. */
function runNote(options: readonly string[], deps: Deps): Outcome {
  const [option] = options;
  if (option !== undefined) return unknownOption('note', option);
  try {
    return { exitCode: 0, stdout: sessionNote(loadConfig(dataDir(deps.env))), stderr: '' };
  } catch (error) {
    const reason = refusalOf(error);
    if (reason === undefined) throw error;
    return { exitCode: EXIT_FAILURE, stdout: '', stderr: `amygdala note: ${reason}\n` };
  }
}

function runInit(options: readonly string[], deps: Deps): Outcome {
  const [option] = options;
  if (option !== undefined) return unknownOption('init', option);
  try {
    const lines = init(dataDir(deps.env), deps);
    return { exitCode: 0, stdout: lines.map((line) => `${line}\n`).join(''), stderr: '' };
  } catch (error) {
    const reason = refusalOf(error);
    if (reason === undefined) throw error;
    return { exitCode: EXIT_FAILURE, stdout: '', stderr: `amygdala init: ${reason}\n` };
  }
}

/** `key touch-id | password`: how the key unlocks (decision 47). The Keychain item always stays. */
function runKey(args: readonly string[], deps: Deps): Outcome {
  const [verb, extra] = args;
  if ((verb !== 'touch-id' && verb !== 'password') || extra !== undefined) {
    return usageError('key', 'say touch-id or password');
  }
  const dir = dataDir(deps.env);
  const file = join(dir, TOUCHID_FILE);
  if (verb === 'password') {
    if (!existsSync(file)) return said('the key already unlocks with the Keychain password');
    rmSync(file);
    return said('the key now unlocks with the Keychain password');
  }
  const available = deps.touchId?.available() ?? { ok: false, reason: 'no Touch ID helper' };
  if (!available.ok) return refused('key', `Touch ID is not available: ${available.reason}`);
  const keychain = deps.keychain ?? deps.store;
  // A temporary name, then a rename: an old or broken key.touchid is replaced in one step.
  const temp = `${file}.new-${String(process.pid)}`;
  try {
    const key = Buffer.from(loadKey(dir, keychain)).toString('hex');
    rmSync(temp, { force: true });
    deps.touchId?.wrap(temp, key);
    renameSync(temp, file);
  } catch (error) {
    const reason = refusalOf(error);
    if (reason === undefined) throw error;
    return refused('key', reason);
  } finally {
    rmSync(temp, { force: true });
  }
  return said(
    'the key now unlocks with Touch ID; the Keychain item stays as the backup\na running proxy keeps the key it has; the next start asks for Touch ID',
  );
}

const said = (line: string): Outcome => ({ exitCode: 0, stdout: `${line}\n`, stderr: '' });

const refused = (command: string, reason: string): Outcome => ({
  exitCode: EXIT_FAILURE,
  stdout: '',
  stderr: `amygdala ${command}: ${reason}\n`,
});

const usageError = (command: string, message: string): Outcome => ({
  exitCode: EXIT_USAGE,
  stdout: '',
  stderr: `amygdala ${command}: ${message}. Run amygdala --help.\n`,
});

interface AddOptions {
  readonly input: string;
  readonly format: Format;
  readonly name: string;
  readonly column?: string;
  readonly skipBad: boolean;
  readonly replace: boolean;
}

// A list named after its file: "ACAS export 2026.csv" becomes acas-export-2026.
const nameFrom = (input: string) =>
  input === '-'
    ? 'stdin'
    : basename(input, extname(input))
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');

/** `denylist add`'s options, or the usage error they make. */
function addOptions(options: readonly string[]): AddOptions | Outcome {
  const values: Partial<Record<'--name' | '--format' | '--column', string>> = {};
  let input: string | undefined;
  let skipBad = false;
  let replace = false;
  for (let i = 0; i < options.length; i++) {
    const option = String(options[i]);
    if (option === '--name' || option === '--format' || option === '--column') {
      const value = options[i + 1];
      if (value === undefined) return usageError('denylist add', `${option} needs a value`);
      values[option] = value;
      i++;
    } else if (option === '--skip-bad') skipBad = true;
    else if (option === '--replace') replace = true;
    else if (option.startsWith('--') || input !== undefined) {
      return unknownOption('denylist add', option);
    } else input = option;
  }
  if (input === undefined) return usageError('denylist add', 'name a file, or - for stdin');
  const format = values['--format'] ?? (input === '-' ? 'smi' : formatOf(input));
  const known = FORMATS.find((name) => name === format);
  if (known === undefined) {
    return usageError('denylist add', `can't tell the format: add --format ${FORMATS.join('|')}`);
  }
  return {
    input,
    format: known,
    name: values['--name'] ?? nameFrom(input),
    ...(values['--column'] === undefined ? {} : { column: values['--column'] }),
    skipBad,
    replace,
  };
}

/** `secrets reload`: the running proxy reads its Keychain items again (#134); counts only. */
async function runSecrets(args: readonly string[], deps: MainDeps): Promise<Outcome> {
  const [verb, extra] = args;
  if (verb !== 'reload') return usageError('secrets', 'reload');
  if (extra !== undefined) return unknownOption('secrets reload', extra);
  const dir = dataDir(deps.env);
  if ((await queryStatus(dir)) === undefined) {
    return {
      exitCode: EXIT_FAILURE,
      stdout: '',
      stderr: "amygdala secrets: amygdala isn't running: amygdala start\n",
    };
  }
  const reply = Object(await controlRequest(dir, { op: 'secrets-reload' })) as Record<
    string,
    unknown
  >;
  if (reply.ok !== true) {
    return {
      exitCode: EXIT_FAILURE,
      stdout: '',
      stderr: `amygdala secrets: ${String(reply.error)}\n`,
    };
  }
  return { exitCode: 0, stdout: `secrets: ${String(reply.secrets)} in use\n`, stderr: '' };
}

/** `denylist add | list | remove`: the structures denylist mode protects (E2, decision 40). */
async function runDenylist(args: readonly string[], deps: MainDeps): Promise<Outcome> {
  const [verb, ...options] = args;
  const dir = dataDir(deps.env);
  try {
    if (verb === 'add') {
      const parsed = addOptions(options);
      if ('exitCode' in parsed) return parsed;
      const input =
        parsed.input === '-' ? await deps.readStdin() : readFileSync(parsed.input, 'utf8');
      const stdout = await addList(
        dir,
        { ...parsed, text: input },
        {
          store: deps.store,
          ...(deps.loadRDKit === undefined ? {} : { loadRDKit: deps.loadRDKit }),
          ...(deps.now === undefined ? {} : { now: deps.now }),
        },
      );
      return { exitCode: 0, stdout, stderr: '' };
    }
    if (verb === 'list' || verb === 'remove') {
      const [name, extra] = options;
      if (verb === 'list' && name !== undefined) return unknownOption('denylist list', name);
      if (verb === 'remove' && name === undefined) {
        return usageError('denylist remove', 'name the list to remove');
      }
      if (extra !== undefined) return unknownOption(`denylist ${verb}`, extra);
      const stdout = name === undefined ? listLists(dir) : await removeNamed(dir, name);
      return { exitCode: 0, stdout, stderr: '' };
    }
  } catch (error) {
    const reason = refusalOf(error);
    if (reason === undefined) throw error;
    return { exitCode: EXIT_FAILURE, stdout: '', stderr: `amygdala denylist: ${reason}\n` };
  }
  return usageError('denylist', 'add, list or remove');
}
