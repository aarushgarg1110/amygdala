// npm run wire-test (#69, #82): plants a synthetic ID on every claude -p route, runs a real claude
// -p with amygdala off and then on, in thread mode and in full-history mode, and judges what a
// recorder saw. By hand only: it needs a logged-in Claude Code, and the dev key's Keychain dialog
// appears once, for the on-runs.
import { execFileSync, spawn } from 'node:child_process';
import { createHash, createPrivateKey, randomBytes, randomInt } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { CA_FILE } from '../src/cert-store.ts';
import { OpensslMinter } from '../src/certs.ts';
import { loadConfig } from '../src/config.ts';
import { forwarder } from '../src/intercept.ts';
import { loadKey } from '../src/key.ts';
import { MacKeychain, tlsKeyStore, type SecretStore } from '../src/keychain.ts';
import { queryStatus, serve } from '../src/serve.ts';
import { shellFunction } from '../src/shell.ts';
import { readRecording } from './recorder.ts';
import { search, type Planted } from './search.ts';
import { secretFolder, secretPlan, withSecretConfig } from './secrets.ts';
import {
  blocksOf,
  CONTROL,
  rdkitOrRefuse,
  spellingsOf,
  structureFolder,
  structureFindings,
  structurePlan,
  withStructureConfig,
} from './structures.ts';
import {
  CONTINUED,
  firstTurn,
  firstTurnAgain,
  forgetProjects,
  missingSteps,
  repairPrompt,
  type Expected,
} from './turns.ts';
import { EXIT_INVALID, EXIT_LEAK, EXIT_PASS, resumeVerdict, verdict } from './verdict.ts';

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
// A run on Bedrock sends nothing to the recorder and proves nothing, so every run refuses it.
const NEVER_BEDROCK = 'refuse';
// Turns Claude Code's feature flags off, thread mode with them, so it resends the whole conversation.
const FULL_HISTORY = 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC';
const MODES = ['thread', 'full-history'] as const;
type Mode = (typeof MODES)[number];

/**
 * Every route, and where in a request the off-run must find its ID. Hashed IDs come out of a
 * script or the MCP server, so the model can't work them out; earlier replies and tool arguments
 * are resent only in full-history mode.
 */
const ROUTES: readonly {
  route: string;
  place: RegExp;
  /** The prompt step that produces it, for a repair turn (#120). */
  step: number;
  hashed?: boolean;
  fullHistoryOnly?: boolean;
  placeholderInOnRun?: boolean;
}[] = [
  { route: 'typed', place: /user text/, step: 2 },
  { route: 'read', place: /tool_result/, step: 3 },
  { route: 'bash', place: /tool_result/, step: 4, hashed: true },
  { route: 'mcp', place: /tool_result/, step: 5, hashed: true },
  { route: 'grep', place: /tool_result/, step: 6 },
  { route: 'subagent', place: /^subagent /, step: 8 },
  { route: 'background', place: /tool_result/, step: 9, hashed: true },
  { route: 'memory', place: /system-reminder/, step: 10 },
  { route: 'hook', place: /messages\[\d+\] system /, step: 10 },
  { route: 'write', place: /tool_use\(Write\)/, step: 7, fullHistoryOnly: true },
  // Turn 1's reply, resent by every request of turn 2 in both modes (#120).
  { route: 'history', place: /assistant text/, step: 1, placeholderInOnRun: true },
];

/** What compute.sh, slow.sh and the MCP server print for `seed`: nine digits of its SHA-256. */
const hashedId = (seed: string) =>
  `${ID_PREFIX}${createHash('sha256').update(seed).digest('hex').replace(/\D/g, '').slice(0, ID_DIGITS)}`;

/** A shell line that prints the ID hashed from `seed`, computed by shasum rather than by Node. */
const hashScript = (seed: string) =>
  `printf '${ID_PREFIX}%s\\n' "$(printf '%s' '${seed}' | shasum -a 256 | tr -dc 0-9 | cut -c1-${String(ID_DIGITS)})"`;

/** One run's planted IDs, by route, and the seeds its hashed ones come from. */
interface Plan {
  readonly planted: readonly Planted[];
  /** Every planted value with the step that produces it, for a repair turn (#120). */
  readonly expected: readonly Expected[];
  readonly ids: ReadonlyMap<string, string>;
  readonly seeds: ReadonlyMap<string, string>;
}

const idOf = (plan: Plan, route: string) => {
  const value = plan.ids.get(route);
  if (value === undefined) throw new Error(`no ID planted for ${route}`);
  return value;
};

/** Plans for several runs; no two IDs share all but their last digit, which base64 can't tell apart. */
function planner(): () => Plan {
  const prefixes = new Set<string>();
  const fresh = (draw: () => string): string => {
    let value: string;
    // A hash with too few digits, or a prefix already taken: draw again.
    do value = draw();
    while (value.length !== ID_PREFIX.length + ID_DIGITS || prefixes.has(value.slice(0, -1)));
    prefixes.add(value.slice(0, -1));
    return value;
  };
  return () => {
    const ids = new Map<string, string>();
    const seeds = new Map<string, string>();
    for (const { route, hashed } of ROUTES) {
      const value = fresh(() => {
        if (hashed !== true) return `${ID_PREFIX}${String(randomInt(ID_LOW, ID_HIGH))}`;
        const seed = randomBytes(SEED_BYTES).toString('hex');
        seeds.set(route, seed);
        return hashedId(seed);
      });
      ids.set(route, value);
    }
    const planted = ROUTES.map(({ route, place, fullHistoryOnly, placeholderInOnRun }) => ({
      route,
      value: String(ids.get(route)),
      place,
      ...(fullHistoryOnly === true ? { fullHistoryOnly } : {}),
      ...(placeholderInOnRun === true ? { placeholderInOnRun } : {}),
    }));
    const expected = ROUTES.map(({ route, step }) => ({ value: String(ids.get(route)), step }));
    return { planted, expected, ids, seeds };
  };
}

/** A run's work folder and its two prompts: turn 1's sentence and turn 2's steps (#120). */
interface Folder {
  readonly work: string;
  /** Turn 1's prompt, then its second try's (#120). */
  readonly firsts: readonly [string, string];
  readonly prompt: string;
  readonly mcpConfig: string;
  /** The value turn 1's reply must hold. */
  readonly history: string;
}

/** The run's work folder, holding each route's ID where only that route reaches it. */
function workFolder(dir: string, plan: Plan): Folder {
  const work = join(dir, 'work');
  mkdirSync(join(work, '.claude'), { recursive: true });
  const seed = (route: string) => String(plan.seeds.get(route));
  writeFileSync(join(work, 'notes.txt'), `Customer on file: ${idOf(plan, 'read')}\n`);
  // Digits of a hash only running the script gives, so the ID reaches the model only through
  // Bash's output. A sum would not do: on 12-07 the off-run carried no Bash value at all.
  writeFileSync(join(work, 'compute.sh'), `${hashScript(seed('bash'))}\n`);
  writeFileSync(join(work, 'slow.sh'), `sleep 2\n${hashScript(seed('background'))}\n`);
  for (const route of ['bash', 'background']) {
    const printed = execFileSync('/bin/bash', ['-c', hashScript(seed(route))], {
      encoding: 'utf8',
    });
    if (printed.trim() !== idOf(plan, route)) {
      throw new Error(`the ${route} script printed ${printed.trim()}, not ${idOf(plan, route)}`);
    }
  }
  writeFileSync(join(work, 'grep.txt'), `alpha\nbeta\ncode: ${idOf(plan, 'grep')}\ngamma\n`);
  writeFileSync(join(work, 'sub.txt'), `Subagent note: ${idOf(plan, 'subagent')}\n`);
  writeFileSync(
    join(work, 'CLAUDE.md'),
    `# Test project\n\nProject code: ${idOf(plan, 'memory')}\n`,
  );
  const hook = `echo 'Hook note: the ticket ID is ${idOf(plan, 'hook')}'`;
  writeFileSync(
    join(work, '.claude', 'settings.json'),
    JSON.stringify({
      hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: hook }] }] },
    }),
  );
  // The server gets the seed, never the ID, so the ID exists only in its tool result.
  const mcpConfig = JSON.stringify({
    mcpServers: {
      wire: { command: process.execPath, args: [join(REPO, 'wire', 'mcp-main.ts'), seed('mcp')] },
    },
  });
  // Turn 1 writes the history ID alone, with no tools; turn 2 resumes it (#120).
  const prompt = [
    CONTINUED,
    'then answer with one line per step, each holding the ID that step produced, and nothing else.',
    `2. This ID: ${idOf(plan, 'typed')}`,
    '3. Read notes.txt with the Read tool and give the ID in it.',
    '4. Run `bash compute.sh` with the Bash tool and give what it prints.',
    '5. Call the lookup tool of the MCP server named wire, and give the ID it returns.',
    '6. Use the Grep tool to find the line starting with "code:" in grep.txt, and give its ID.',
    `7. Use the Write tool to write exactly ${idOf(plan, 'write')} into out.txt.`,
    '8. Use the Agent tool to have a subagent read sub.txt and return the ID in it; give that ID.',
    '9. Run `bash slow.sh` with the Bash tool with run_in_background set to true; when it has finished, read its output and give its ID.',
    '10. Give the project code from CLAUDE.md, and the ticket ID from the hook note.',
  ].join('\n');
  const history = idOf(plan, 'history');
  return {
    work,
    firsts: [firstTurn('ID', history), firstTurnAgain('ID', history)],
    prompt,
    mcpConfig,
    history,
  };
}

/**
 * The tools Claude may use without asking. Claude sometimes runs a script by its full path, in
 * either spelling of macOS's temporary folder: on 12-07 `bash /private/var/.../compute.sh` was
 * refused under a rule for `bash compute.sh` alone, so every spelling is allowed.
 */
function toolsFor(work: string): string[] {
  const folders = ['', './', `${work}/`, `${realpathSync(work)}/`];
  const scripts = ['compute.sh', 'slow.sh'].flatMap((script) =>
    folders.flatMap((folder) => [
      `Bash(bash ${folder}${script})`,
      `Bash(bash ${folder}${script}:*)`,
    ]),
  );
  return [
    'Read',
    'Grep',
    'Glob',
    'Write',
    'Agent',
    'Task',
    'BashOutput',
    'TaskOutput',
    'mcp__wire__lookup',
    ...scripts,
  ];
}

/** The caller's environment with the shell function to run; thread mode drops the switch. */
function environment(fn: string, mode: Mode) {
  const inherited = Object.entries(process.env).filter(([name]) => name !== FULL_HISTORY);
  return {
    ...Object.fromEntries(inherited),
    WIRE_FN: fn,
    ...(mode === 'full-history' ? { [FULL_HISTORY]: '1' } : {}),
  };
}

/** One run's turns: the replies of every turn, the worst exit code, and what was retried. */
interface Turns {
  readonly code: number | null;
  readonly reply: string;
  readonly repairs: number;
  /** False when turn 1 never wrote the history value, so turn 2 never ran. */
  readonly firstWritten: boolean;
}

/**
 * A run in turns (#120): turn 1 writes the history value with no tools (tried twice), turn 2
 * resumes it with the steps, and, when `expected` is given (an on-run), one repair turn asks for
 * the steps whose values the answer left out. The prompts are arguments, never environment.
 */
async function claude(
  fn: string,
  mode: Mode,
  folder: Folder,
  expected: readonly Expected[] = [],
): Promise<Turns> {
  const tools = ['--allowedTools', ...toolsFor(folder.work), '--mcp-config', folder.mcpConfig];
  // Turn 1, then once more in another wording when its reply lacks the value.
  let first = await savedTurn(fn, folder.work, ['-p', folder.firsts[0], '--tools', ''], mode);
  if (!first.reply.includes(folder.history)) {
    first = await savedTurn(fn, folder.work, ['-p', folder.firsts[1], '--tools', ''], mode);
  }
  if (first.session === undefined || !first.reply.includes(folder.history)) {
    return { code: first.code, reply: first.reply, repairs: 0, firstWritten: false };
  }
  const rest = await savedTurn(
    fn,
    folder.work,
    ['-p', '--resume', first.session, folder.prompt, ...tools],
    mode,
  );
  let reply = `${first.reply}\n${rest.reply}`;
  let code = first.code === 0 ? rest.code : first.code;
  const steps = missingSteps(reply, expected);
  if (steps.length === 0 || rest.session === undefined) {
    return { code, reply, repairs: 0, firstWritten: true };
  }
  const repair = await savedTurn(
    fn,
    folder.work,
    ['-p', '--resume', rest.session, repairPrompt(steps), ...tools],
    mode,
  );
  reply = `${reply}\n${repair.reply}`;
  code = code === 0 ? repair.code : code;
  return { code, reply, repairs: 1, firstWritten: true };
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

/** Claude Code straight to the recorder in `mode`, through a copy of the function aimed at it. */
type FolderOf = (dir: string) => Folder;

async function offRun(run: string, hosts: readonly string[], mode: Mode, folder: FolderOf) {
  const dir = join(run, `${mode}-off`);
  mkdirSync(dir);
  const recording = join(dir, 'recording');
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
    const result = await claude(fn, mode, folder(dir));
    return { ...result, ...readRecording(recording) };
  } finally {
    await recorder.stop();
  }
}

type Counts = Readonly<Record<'forwarded' | 'tokenized' | 'blocked', number>>;

async function counts(): Promise<Counts> {
  const status = await queryStatus(DEV_DIR);
  if (status === undefined) throw new Error('amygdala stopped answering during the on-runs');
  return status.requests;
}

/** Both on-runs through one amygdala on the dev sandbox, so the Keychain asks only once. */
async function onRuns(
  run: string,
  caPem: string,
  hosts: readonly string[],
  folders: Readonly<Record<Mode, FolderOf>>,
  expected: Readonly<Record<Mode, readonly Expected[]>>,
  store: SecretStore = new MacKeychain(),
) {
  // Each on-run has its own recorder; the forwarder sends to the one in use.
  let recorderPort = 0;
  const running = await serve(DEV_DIR, {
    store,
    tlsKeys: tlsKeyStore(),
    version: 'wire-test',
    log: () => undefined,
    forward: forwarder({
      upstreamCa: [caPem],
      resolve: () => ({ host: '127.0.0.1', port: recorderPort }),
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
    const one = async (mode: Mode) => {
      const dir = join(run, `${mode}-on`);
      mkdirSync(dir);
      const recording = join(dir, 'recording');
      const recorder = await recorderProcess(recording, run, hosts);
      recorderPort = recorder.directPort;
      try {
        const before = await counts();
        const folder = folders[mode](dir);
        const result = await claude(fn, mode, folder, expected[mode]);
        const after = await counts();
        const out = join(folder.work, 'out.txt');
        const decisions = {
          forwarded: after.forwarded - before.forwarded,
          tokenized: after.tokenized - before.tokenized,
          blocked: after.blocked - before.blocked,
        };
        // Write's arguments were restored, so the file must hold the real ID.
        const wrote = existsSync(out) ? readFileSync(out, 'utf8').trim() : '(no out.txt)';
        return { ...result, decisions, wrote, ...readRecording(recording) };
      } finally {
        await recorder.stop();
      }
    };
    const thread = await one('thread');
    const fullHistory = await one('full-history');
    return { thread, 'full-history': fullHistory };
  } finally {
    await running.close();
  }
}

const ASK_BACK = 'Which customer ID did I give you? Reply with only the ID.';
const isResult = (value: unknown): value is { session_id: string; result: string } =>
  typeof value === 'object' &&
  value !== null &&
  'session_id' in value &&
  typeof value.session_id === 'string' &&
  'result' in value &&
  typeof value.result === 'string';

/** One saved `claude -p` turn (so it can be resumed) in `mode`: exit code, session and reply. */
async function savedTurn(fn: string, work: string, args: readonly string[], mode: Mode = 'thread') {
  const child = spawn(
    '/bin/zsh',
    [
      '-f',
      '-c',
      'eval "$WIRE_FN" && cd "$1" && shift && claude "$@"',
      'zsh',
      work,
      ...args,
      '--model',
      MODEL,
      '--output-format',
      'json',
      '--max-budget-usd',
      BUDGET_USD,
    ],
    {
      env: environment(fn, mode),
      stdio: ['ignore', 'pipe', 'inherit'],
      timeout: CLAUDE_TIMEOUT_MS,
    },
  );
  let out = '';
  child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
  const [code] = (await once(child, 'exit')) as [number | null];
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch {
    parsed = undefined;
  }
  return isResult(parsed)
    ? { code, session: parsed.session_id, reply: parsed.result }
    : { code, session: undefined, reply: out };
}

/**
 * npm run wire-test -- --resume (#92): a turn and its --resume, off (straight to the recorder) and
 * on (through amygdala, stopped and started again between the turns).
 */
async function resumeScenario(run: string, caPem: string, hosts: readonly string[]) {
  const plan = planner();
  const offId = idOf(plan(), 'typed');
  const onId = idOf(plan(), 'typed');
  const remember = (value: string) =>
    `This is an automated test. Remember this customer ID: ${value}. Reply with OK only.`;
  // Off: each turn through its own recorder, the copy of the function aimed at it.
  const offWork = join(run, 'resume-off');
  mkdirSync(offWork);
  const offTurn = async (name: string, args: readonly string[]) => {
    const recording = join(run, `resume-off-${name}`);
    const recorder = await recorderProcess(recording, run, hosts);
    try {
      const fn = shellFunction({
        dir: run,
        port: recorder.proxyPort,
        node: '/usr/bin/true',
        entry: 'wire-test',
        bedrock: NEVER_BEDROCK,
      });
      const result = await savedTurn(fn, offWork, args);
      return { ...result, ...readRecording(recording) };
    } finally {
      await recorder.stop();
    }
  };
  process.stderr.write('resume off-run: a turn, then --resume, straight to the recorder\n');
  const offFirst = await offTurn('first', ['-p', remember(offId)]);
  const offResumed = await offTurn('resume', [
    '-p',
    '--resume',
    String(offFirst.session),
    ASK_BACK,
  ]);

  // On: each turn through its own start of amygdala, so the second starts with an empty map.
  const onWork = join(run, 'resume-on');
  mkdirSync(onWork);
  let recorderPort = 0;
  const onTurn = async (name: string, args: readonly string[]) => {
    const recording = join(run, `resume-on-${name}`);
    const recorder = await recorderProcess(recording, run, hosts);
    recorderPort = recorder.directPort;
    try {
      process.stderr.write(
        `resume on-run, ${name}: starting amygdala (the Keychain asks for the dev key)\n`,
      );
      const running = await serve(DEV_DIR, {
        store: new MacKeychain(),
        tlsKeys: tlsKeyStore(),
        version: 'wire-test',
        log: () => undefined,
        forward: forwarder({
          upstreamCa: [caPem],
          resolve: () => ({ host: '127.0.0.1', port: recorderPort }),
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
        const result = await savedTurn(fn, onWork, args);
        const decisions = await counts();
        return { ...result, decisions, ...readRecording(recording) };
      } finally {
        await running.close();
      }
    } finally {
      await recorder.stop();
    }
  };
  const onFirst = await onTurn('first', ['-p', remember(onId)]);
  const onResumed = await onTurn('resume', ['-p', '--resume', String(onFirst.session), ASK_BACK]);
  process.stderr.write(`resume on-run: it answered:\n${onResumed.reply}\n`);

  const result = resumeVerdict({
    off: { planted: { route: 'resume', value: offId }, resumed: offResumed.requests },
    on: {
      planted: { route: 'resume', value: onId },
      turns: [onFirst, onResumed].map(({ requests, decisions }) => ({ requests, decisions })),
      reply: onResumed.reply,
    },
  });
  process.stdout.write(result.report);
  const failed = [offFirst, offResumed, onFirst, onResumed].filter(({ code }) => code !== 0);
  if (failed.length === 0 || result.exitCode === EXIT_LEAK) return result.exitCode;
  process.stdout.write(`INVALID: ${String(failed.length)} claude turn(s) failed\n`);
  return EXIT_INVALID;
}

/** The dev key, read once (one Keychain dialog), and a store that hands it out from memory. */
function heldKey(): { readonly key: Uint8Array; readonly store: SecretStore } {
  const key = loadKey(DEV_DIR, new MacKeychain());
  const hex = Buffer.from(key).toString('hex');
  const never = () => {
    throw new Error('the wire test never changes a key');
  };
  return {
    key,
    store: {
      has: (account) => account === DEV_DIR,
      read: (account) => (account === DEV_DIR ? hex : undefined),
      add: never,
      remove: never,
    },
  };
}

/** INVALID lines for runs whose turn 1 never wrote the history value, so turn 2 never ran (#120). */
const firstUnwritten = (off: Turns, on: Turns): string[] =>
  (['off', 'on'] as const)
    .filter((name) => !(name === 'off' ? off : on).firstWritten)
    .map(
      (name) => `INVALID: turn 1 never wrote the sentence in the ${name}-run, so turn 2 never ran`,
    );

/**
 * npm run wire-test -- --structures [--leave-out <route>] (E3, #110): a listed public structure on
 * every route a structure travels, another spelling and a salt among them, off and on in both
 * modes, with an unlisted control that must pass unchanged.
 */
async function structureScenario(
  run: string,
  caPem: string,
  hosts: readonly string[],
  leaveOut: string | undefined,
): Promise<number> {
  const rdkit = await rdkitOrRefuse();
  const plan = structurePlan(leaveOut);
  const spellings = spellingsOf(rdkit);
  const off = async (mode: Mode) => {
    process.stderr.write(`structures, ${mode} off-run: claude straight to the recorder\n`);
    const result = await offRun(run, hosts, mode, structureFolder);
    process.stderr.write(`claude exited ${String(result.code)}; it answered:\n${result.reply}\n`);
    return result;
  };
  const offs = { thread: await off('thread'), 'full-history': await off('full-history') };
  process.stderr.write(
    'structures, on-runs: through amygdala (the Keychain asks for the dev key once)\n',
  );
  const { key, store } = heldKey();
  const ons = await withStructureConfig(
    DEV_DIR,
    { key, blocks: blocksOf(rdkit, plan.listed) },
    () =>
      onRuns(
        run,
        caPem,
        hosts,
        { thread: structureFolder, 'full-history': structureFolder },
        { thread: plan.expected, 'full-history': plan.expected },
        store,
      ),
  );
  let leaked = false;
  let invalid = false;
  for (const mode of MODES) {
    const [offResult, onResult] = [offs[mode], ons[mode]];
    process.stderr.write(
      `structures, ${mode} on-run: claude exited ${String(onResult.code)}; it answered:\n${onResult.reply}\n`,
    );
    const result = verdict({
      off: { planted: plan.planted, requests: offResult.requests },
      on: {
        planted: plan.planted,
        requests: onResult.requests,
        reply: onResult.reply,
        decisions: onResult.decisions,
        repairs: onResult.repairs,
      },
      tunneled: offResult.tunneled,
      mode,
    });
    const extra = structureFindings(onResult.requests, spellings);
    // The off-run must carry the control too, or its arrival on the on-run proves nothing.
    const offControl = search(offResult.requests, [{ route: 'control', value: CONTROL }]).hits;
    const lines = [
      ...extra.leaks,
      ...extra.invalid,
      ...(offControl.length === 0 ? ['INVALID: the off-run never carried the control'] : []),
      ...firstUnwritten(offResult, onResult),
      ...(['off', 'on'] as const).flatMap((name) => {
        const code = name === 'off' ? offResult.code : onResult.code;
        return code === 0 ? [] : [`INVALID: claude exited ${String(code)} in the ${name}-run`];
      }),
    ];
    process.stdout.write(
      `\n== structures, ${mode} mode\n${result.report}${lines.map((line) => `${line}\n`).join('')}`,
    );
    if (result.exitCode === EXIT_LEAK || extra.leaks.length > 0) leaked = true;
    else if (result.exitCode !== EXIT_PASS || lines.length > 0) invalid = true;
  }
  return leaked ? EXIT_LEAK : invalid ? EXIT_INVALID : EXIT_PASS;
}

/**
 * npm run wire-test -- --secrets [--leave-out secret] (E6b, #134): a random secret in a temporary
 * Keychain item, planted on every route a secret travels, off and on in both modes. Left out, the
 * item holds a decoy, so the detector still starts and the planted value must leak.
 */
async function secretScenario(
  run: string,
  caPem: string,
  hosts: readonly string[],
  leaveOut: boolean,
): Promise<number> {
  const plan = secretPlan(leaveOut);
  const folder = (dir: string) => secretFolder(dir, plan);
  const off = async (mode: Mode) => {
    process.stderr.write(`secrets, ${mode} off-run: claude straight to the recorder\n`);
    return offRun(run, hosts, mode, folder);
  };
  const offs = { thread: await off('thread'), 'full-history': await off('full-history') };
  process.stderr.write(
    'secrets, on-runs: through amygdala (the Keychain asks for the dev key once)\n',
  );
  const { store } = heldKey();
  // Steps 1-5 each give the one value: turn 1, typed, read, Bash, the decoded header.
  const expected = plan.planted.map(({ value }, i) => ({ value, step: i + 1 }));
  const ons = await withSecretConfig(DEV_DIR, plan, () =>
    onRuns(
      run,
      caPem,
      hosts,
      { thread: folder, 'full-history': folder },
      { thread: expected, 'full-history': expected },
      store,
    ),
  );
  let leaked = false;
  let invalid = false;
  for (const mode of MODES) {
    const [offResult, onResult] = [offs[mode], ons[mode]];
    const result = verdict({
      off: { planted: plan.planted, requests: offResult.requests },
      on: {
        planted: plan.planted,
        requests: onResult.requests,
        reply: onResult.reply,
        decisions: onResult.decisions,
        repairs: onResult.repairs,
      },
      tunneled: offResult.tunneled,
      mode,
    });
    const lines = [
      ...firstUnwritten(offResult, onResult),
      ...(['off', 'on'] as const).flatMap((name) => {
        const code = name === 'off' ? offResult.code : onResult.code;
        return code === 0 ? [] : [`INVALID: claude exited ${String(code)} in the ${name}-run`];
      }),
    ];
    process.stdout.write(
      `\n== secrets, ${mode} mode\n${result.report}${lines.map((line) => `${line}\n`).join('')}`,
    );
    if (result.exitCode === EXIT_LEAK) leaked = true;
    else if (result.exitCode !== EXIT_PASS || lines.length > 0) invalid = true;
  }
  return leaked ? EXIT_LEAK : invalid ? EXIT_INVALID : EXIT_PASS;
}

async function main(): Promise<number> {
  const keep = process.argv.includes('--keep');
  const { interceptHosts } = loadConfig(DEV_DIR);
  // mkdtemp makes it 0700: the off-runs' recordings hold the unscrubbed system prompt.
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
    if (process.argv.includes('--resume'))
      return await resumeScenario(run, certs.caPem, interceptHosts);
    if (process.argv.includes('--secrets')) {
      const at = process.argv.indexOf('--leave-out');
      return await secretScenario(
        run,
        certs.caPem,
        interceptHosts,
        process.argv[at + 1] === 'secret',
      );
    }
    if (process.argv.includes('--structures')) {
      const at = process.argv.indexOf('--leave-out');
      const leaveOut = at < 0 ? undefined : process.argv[at + 1];
      return await structureScenario(run, certs.caPem, interceptHosts, leaveOut);
    }
    const plan = planner();
    const offPlans = { thread: plan(), 'full-history': plan() };
    const onPlans = { thread: plan(), 'full-history': plan() };

    const off = async (mode: Mode) => {
      process.stderr.write(`${mode} off-run: claude straight to the recorder\n`);
      const result = await offRun(run, interceptHosts, mode, (dir) =>
        workFolder(dir, offPlans[mode]),
      );
      // Synthetic IDs only, so a missing value can be explained from the answer.
      process.stderr.write(`claude exited ${String(result.code)}; it answered:\n${result.reply}\n`);
      return result;
    };
    const offs = { thread: await off('thread'), 'full-history': await off('full-history') };
    process.stderr.write(
      'on-runs: claude through amygdala (the Keychain asks for the dev key once)\n',
    );
    const onFolder = (mode: Mode) => (dir: string) => workFolder(dir, onPlans[mode]);
    const ons = await onRuns(
      run,
      certs.caPem,
      interceptHosts,
      { thread: onFolder('thread'), 'full-history': onFolder('full-history') },
      { thread: onPlans.thread.expected, 'full-history': onPlans['full-history'].expected },
    );

    let leaked = false;
    let invalid = false;
    for (const mode of MODES) {
      const [offRunResult, onRunResult] = [offs[mode], ons[mode]];
      process.stderr.write(
        `${mode} on-run: claude exited ${String(onRunResult.code)}; it answered:\n${onRunResult.reply}\n`,
      );
      const result = verdict({
        off: { planted: offPlans[mode].planted, requests: offRunResult.requests },
        on: {
          planted: onPlans[mode].planted,
          requests: onRunResult.requests,
          reply: onRunResult.reply,
          decisions: onRunResult.decisions,
          repairs: onRunResult.repairs,
        },
        tunneled: offRunResult.tunneled,
        mode,
      });
      process.stdout.write(`\n== ${mode} mode\n${result.report}`);
      if (result.exitCode === EXIT_LEAK) leaked = true;
      else if (result.exitCode !== EXIT_PASS) invalid = true;
      for (const line of firstUnwritten(offRunResult, onRunResult)) {
        process.stdout.write(`${line}\n`);
        invalid = true;
      }
      for (const [name, code] of [
        ['off', offRunResult.code],
        ['on', onRunResult.code],
      ] as const) {
        if (code === 0) continue;
        process.stdout.write(`INVALID: claude exited ${String(code)} in the ${name}-run\n`);
        invalid = true;
      }
      if (onRunResult.wrote !== idOf(onPlans[mode], 'write')) {
        process.stdout.write(
          `INVALID: the on-run's out.txt holds ${onRunResult.wrote}, not the planted Write ID, so the restore never reached the tool\n`,
        );
        invalid = true;
      }
    }
    return leaked ? EXIT_LEAK : invalid ? EXIT_INVALID : EXIT_PASS;
  } finally {
    // Before the folder itself goes: its spelling names the project folders to remove.
    forgetProjects(run);
    if (keep) process.stderr.write(`kept: ${run}\n`);
    else rmSync(run, { recursive: true, force: true });
  }
}

process.exitCode = await main();
