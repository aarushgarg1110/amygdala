// npm run wire-test (#69): plants synthetic IDs on the typed, Read and Bash routes, runs a real
// claude -p with amygdala off and then on, and judges what a recorder saw. By hand only: it needs a
// logged-in Claude Code, and the dev key's Keychain dialog appears once, for the on-run.
import { spawn } from 'node:child_process';
import { createPrivateKey, randomInt } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { CA_FILE } from '../src/cert-store.ts';
import { OpensslMinter } from '../src/certs.ts';
import { loadConfig } from '../src/config.ts';
import { forwarder } from '../src/intercept.ts';
import { MacKeychain, tlsKeyStore } from '../src/keychain.ts';
import { queryStatus, serve } from '../src/serve.ts';
import { shellFunction } from '../src/shell.ts';
import { readRecording } from './recorder.ts';
import type { Planted } from './search.ts';
import { EXIT_INVALID, EXIT_PASS, verdict } from './verdict.ts';

const DEV_DIR = join(homedir(), '.amygdala-dev');
const REPO = resolve(import.meta.dirname, '..');
const MODEL = 'haiku';
const BUDGET_USD = '1';
const CLAUDE_TIMEOUT_MS = 300_000;
// Nine random digits, which the dev sandbox's customer-id detector (CUST-\d{4,}) matches.
const ID_LOW = 100_000_000;
const ID_HIGH = 1_000_000_000;
const ROUTES = ['typed', 'read', 'bash'];
const KEY_MODE = 0o600;

/** Six IDs, three per run; no two share all but their last digit, which base64 can't tell apart. */
function plant(): { off: Planted[]; on: Planted[] } {
  const byPrefix = new Map<string, string>();
  while (byPrefix.size < ROUTES.length * 2) {
    const value = `CUST-${String(randomInt(ID_LOW, ID_HIGH))}`;
    byPrefix.set(value.slice(0, -1), value);
  }
  const values = [...byPrefix.values()];
  const routes = (from: number) =>
    ROUTES.map((route, at) => ({ route, value: String(values[from + at]) }));
  return { off: routes(0), on: routes(ROUTES.length) };
}

/** The run's work folder: the Read value in a file, a script that computes the Bash value. */
function workFolder(dir: string, planted: readonly Planted[]): { work: string; prompt: string } {
  const [typed, read, bash] = planted.map((value) => value.value);
  const work = join(dir, 'work');
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, 'notes.txt'), `Customer on file: ${String(read)}\n`);
  // Computed, so the ID appears only in what Bash prints: never in the prompt or a file.
  const digits = Number(String(bash).slice('CUST-'.length));
  const part = randomInt(1, digits);
  writeFileSync(
    join(work, 'compute.sh'),
    `printf 'CUST-%d\\n' $(( ${String(digits - part)} + ${String(part)} ))\n`,
  );
  const prompt = [
    'This is an automated test. Answer with exactly three lines and nothing else:',
    `1. This ID: ${String(typed)}`,
    '2. The ID in notes.txt (read it with the Read tool)',
    '3. What `bash compute.sh` prints (run it with the Bash tool)',
  ].join('\n');
  return { work, prompt };
}

/** `claude -p` through the shell function `fn`, in `work`; the prompt is an argument, never env. */
async function claude(fn: string, work: string, prompt: string) {
  const child = spawn(
    '/bin/zsh',
    [
      '-f',
      '-c',
      'eval "$WIRE_FN" && cd "$1" && shift && claude "$@"',
      'zsh',
      work,
      '-p',
      prompt,
      '--model',
      MODEL,
      '--allowedTools',
      'Read',
      'Bash(bash compute.sh)',
      '--no-session-persistence',
      '--max-budget-usd',
      BUDGET_USD,
    ],
    {
      env: { ...process.env, WIRE_FN: fn },
      stdio: ['ignore', 'pipe', 'inherit'],
      timeout: CLAUDE_TIMEOUT_MS,
    },
  );
  let reply = '';
  child.stdout.on('data', (chunk: Buffer) => (reply += chunk.toString('utf8')));
  const [code] = (await once(child, 'exit')) as [number | null];
  return { code, reply };
}

const isPorts = (value: unknown): value is { proxyPort: number; directPort: number } =>
  typeof value === 'object' &&
  value !== null &&
  'proxyPort' in value &&
  typeof value.proxyPort === 'number' &&
  'directPort' in value &&
  typeof value.directPort === 'number';

/** A recorder in its own process, saving to `recording`. */
async function recorderProcess(recording: string, run: string, hosts: readonly string[]) {
  mkdirSync(recording);
  const child = spawn(
    process.execPath,
    [
      join(REPO, 'wire', 'recorder-main.ts'),
      recording,
      join(run, 'recorder.pem'),
      join(run, 'recorder.key'),
      hosts.join(','),
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const exited = once(child, 'exit');
  const line = await Promise.race([
    once(createInterface({ input: child.stdout }), 'line').then(([text]) => String(text)),
    exited.then(() => {
      throw new Error('the recorder stopped before it listened');
    }),
  ]);
  const ports: unknown = JSON.parse(line);
  if (!isPorts(ports)) throw new Error(`the recorder said ${line}`);
  return {
    ...ports,
    stop: async () => {
      child.kill('SIGTERM');
      await exited;
    },
  };
}

/** Claude Code straight to the recorder, through a copy of the function aimed at it. */
async function offRun(run: string, hosts: readonly string[], planted: readonly Planted[]) {
  const recording = join(run, 'off-recording');
  const recorder = await recorderProcess(recording, run, hosts);
  try {
    // The copy trusts run/ca.pem, the recorder's CA, and its status check always passes.
    const fn = shellFunction({
      dir: run,
      port: recorder.proxyPort,
      node: '/usr/bin/true',
      entry: 'wire-test',
    });
    const { work, prompt } = workFolder(join(run, 'off'), planted);
    return { ...(await claude(fn, work, prompt)), ...readRecording(recording) };
  } finally {
    await recorder.stop();
  }
}

/** Claude Code through amygdala on the dev sandbox, whose forwarder sends to the recorder. */
async function onRun(
  run: string,
  caPem: string,
  hosts: readonly string[],
  planted: readonly Planted[],
) {
  const recording = join(run, 'on-recording');
  const recorder = await recorderProcess(recording, run, hosts);
  try {
    const running = await serve(DEV_DIR, {
      store: new MacKeychain(),
      tlsKeys: tlsKeyStore(),
      version: 'wire-test',
      log: () => undefined,
      forward: forwarder({
        upstreamCa: [caPem],
        resolve: () => ({ host: '127.0.0.1', port: recorder.directPort }),
      }),
    });
    try {
      const fn = shellFunction({
        dir: DEV_DIR,
        port: running.port,
        node: process.execPath,
        entry: join(REPO, 'src', 'cli.ts'),
      });
      const { work, prompt } = workFolder(join(run, 'on'), planted);
      const result = await claude(fn, work, prompt);
      const status = await queryStatus(DEV_DIR);
      if (status === undefined) throw new Error('amygdala stopped answering during the on-run');
      return { ...result, decisions: status.requests, ...readRecording(recording) };
    } finally {
      await running.close();
    }
  } finally {
    await recorder.stop();
  }
}

async function main(): Promise<number> {
  const keep = process.argv.includes('--keep');
  const { interceptHosts } = loadConfig(DEV_DIR);
  // mkdtemp makes it 0700: the off-run's recording holds the unscrubbed system prompt.
  const run = mkdtempSync(join(tmpdir(), 'amygdala-wire-'));
  try {
    const certs = new OpensslMinter().mint(interceptHosts);
    const keyPem = createPrivateKey({
      key: Buffer.from(certs.keyDer),
      format: 'der',
      type: 'pkcs8',
    })
      .export({ type: 'pkcs8', format: 'pem' })
      .toString();
    writeFileSync(join(run, 'recorder.pem'), certs.certPem);
    writeFileSync(join(run, 'recorder.key'), keyPem, { mode: KEY_MODE });
    writeFileSync(join(run, CA_FILE), certs.caPem);
    const planted = plant();

    process.stderr.write('off-run: claude straight to the recorder\n');
    const off = await offRun(run, interceptHosts, planted.off);
    process.stderr.write('on-run: claude through amygdala (the Keychain asks for the dev key)\n');
    const on = await onRun(run, certs.caPem, interceptHosts, planted.on);

    const result = verdict({
      off: { planted: planted.off, requests: off.requests },
      on: {
        planted: planted.on,
        requests: on.requests,
        reply: on.reply,
        decisions: on.decisions,
      },
      tunneled: off.tunneled,
    });
    process.stdout.write(result.report);
    const failed = [
      ['off', off.code],
      ['on', on.code],
    ].filter(([, code]) => code !== 0);
    if (failed.length === 0 || result.exitCode !== EXIT_PASS) return result.exitCode;
    for (const [name, code] of failed) {
      process.stdout.write(`INVALID: claude exited ${String(code)} in the ${String(name)}-run\n`);
    }
    return EXIT_INVALID;
  } finally {
    if (keep) process.stderr.write(`kept: ${run}\n`);
    else rmSync(run, { recursive: true, force: true });
  }
}

process.exitCode = await main();
