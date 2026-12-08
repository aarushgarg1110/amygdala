// npm run wire-test (#69): plants synthetic IDs on the typed, Read and Bash routes, runs a real
// claude -p with amygdala off and then on, and judges what a recorder saw. By hand only: it needs a
// logged-in Claude Code, and the dev key's Keychain dialog appears once, for the on-run.
import { execFileSync, spawn } from 'node:child_process';
import { createHash, createPrivateKey, randomBytes, randomInt } from 'node:crypto';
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
const ID_PREFIX = 'CUST-';
const ID_DIGITS = 9;
const SEED_BYTES = 8;
const KEY_MODE = 0o600;
// A run on Bedrock sends nothing to the recorder and proves nothing, so both runs refuse it.
const NEVER_BEDROCK = 'refuse';

/** What compute.sh prints for `seed`: the first nine digits of the seed's SHA-256, in hex. */
const hashedId = (seed: string) =>
  `${ID_PREFIX}${createHash('sha256').update(seed).digest('hex').replace(/\D/g, '').slice(0, ID_DIGITS)}`;

/** One run's planted IDs, and the seed its Bash ID is hashed from. */
interface Plan {
  readonly planted: readonly Planted[];
  readonly seed: string;
}

/** Both runs' IDs; no two share all but their last digit, which base64 can't tell apart. */
function plant(): { off: Plan; on: Plan } {
  const prefixes = new Set<string>();
  const fresh = (draw: () => string): string => {
    let value: string;
    // A hash with too few digits, or a prefix already taken: draw again.
    do value = draw();
    while (value.length !== ID_PREFIX.length + ID_DIGITS || prefixes.has(value.slice(0, -1)));
    prefixes.add(value.slice(0, -1));
    return value;
  };
  const random = () => `${ID_PREFIX}${String(randomInt(ID_LOW, ID_HIGH))}`;
  const plan = (): Plan => {
    let seed = '';
    const typed = fresh(random);
    const read = fresh(random);
    const bash = fresh(() => {
      seed = randomBytes(SEED_BYTES).toString('hex');
      return hashedId(seed);
    });
    const planted = [
      { route: 'typed', value: typed },
      { route: 'read', value: read },
      { route: 'bash', value: bash },
    ];
    return { planted, seed };
  };
  return { off: plan(), on: plan() };
}

/** The run's work folder: the Read value in a file, a script that computes the Bash value. */
function workFolder(dir: string, { planted, seed }: Plan): { work: string; prompt: string } {
  const [typed, read, bash] = planted.map((value) => value.value);
  const work = join(dir, 'work');
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, 'notes.txt'), `Customer on file: ${String(read)}\n`);
  // Digits of a hash only running the script gives, so the ID reaches the model only through
  // Bash's output. A sum would not do: on 12-07 the off-run carried no Bash value at all.
  writeFileSync(
    join(work, 'compute.sh'),
    `printf '${ID_PREFIX}%s\\n' "$(printf '%s' '${seed}' | shasum -a 256 | tr -dc 0-9 | cut -c1-${String(ID_DIGITS)})"\n`,
  );
  const printed = execFileSync('/bin/bash', ['compute.sh'], { cwd: work, encoding: 'utf8' }).trim();
  if (printed !== bash) throw new Error(`compute.sh printed ${printed}, not ${String(bash)}`);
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
async function offRun(run: string, hosts: readonly string[], plan: Plan) {
  const recording = join(run, 'off-recording');
  const recorder = await recorderProcess(recording, run, hosts);
  try {
    // The copy trusts run/ca.pem, the recorder's CA, and its status check always passes.
    const fn = shellFunction({
      dir: run,
      port: recorder.proxyPort,
      node: '/usr/bin/true',
      entry: 'wire-test',
      bedrock: NEVER_BEDROCK,
    });
    const { work, prompt } = workFolder(join(run, 'off'), plan);
    return { ...(await claude(fn, work, prompt)), ...readRecording(recording) };
  } finally {
    await recorder.stop();
  }
}

/** Claude Code through amygdala on the dev sandbox, whose forwarder sends to the recorder. */
async function onRun(run: string, caPem: string, hosts: readonly string[], plan: Plan) {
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
        bedrock: NEVER_BEDROCK,
      });
      const { work, prompt } = workFolder(join(run, 'on'), plan);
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
    // Synthetic IDs only, so a missing value can be explained from the answer.
    process.stderr.write(
      `off-run: claude exited ${String(off.code)}; it answered:\n${off.reply}\n`,
    );
    process.stderr.write('on-run: claude through amygdala (the Keychain asks for the dev key)\n');
    const on = await onRun(run, certs.caPem, interceptHosts, planted.on);
    process.stderr.write(`on-run: claude exited ${String(on.code)}; it answered:\n${on.reply}\n`);

    const result = verdict({
      off: { planted: planted.off.planted, requests: off.requests },
      on: {
        planted: planted.on.planted,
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
    for (const [name, code] of failed) {
      process.stdout.write(`claude exited ${String(code)} in the ${String(name)}-run\n`);
    }
    if (failed.length === 0 || result.exitCode !== EXIT_PASS) return result.exitCode;
    process.stdout.write('INVALID: a claude run failed, so its pass proves nothing\n');
    return EXIT_INVALID;
  } finally {
    if (keep) process.stderr.write(`kept: ${run}\n`);
    else rmSync(run, { recursive: true, force: true });
  }
}

process.exitCode = await main();
