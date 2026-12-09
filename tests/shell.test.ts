import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { CA_FILE } from '../src/cert-store.ts';
import { CONFIG_FILE, DEFAULT_BEDROCK, type BedrockChoice } from '../src/config.ts';
import { main } from '../src/run.ts';
import {
  CLAUDE_SETTINGS,
  claudeSettings,
  quoted,
  refusingFunction,
  setupLine,
  shellFunction,
} from '../src/shell.ts';
import { CLEANUP, cleanup, CONFIG, dataFolder, mainDeps, type Folder } from './harness.ts';

afterEach(cleanup);

const SHELL_ARGS: Record<string, readonly string[]> = {
  zsh: ['-f', '-c'],
  bash: ['--noprofile', '--norc', '-c'],
};
// What the fake claude reports from its environment.
const WATCHED = [
  'HTTPS_PROXY',
  'https_proxy',
  'NODE_EXTRA_CA_CERTS',
  'ENABLE_CLAUDEAI_MCP_SERVERS',
  'DISABLE_FEEDBACK_COMMAND',
  'CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY',
  'DISABLE_ERROR_REPORTING',
  'NO_PROXY',
  'no_proxy',
  'CLAUDE_CODE_USE_BEDROCK',
  'ANTHROPIC_BASE_URL',
];

/** A folder for the function: a fake claude on PATH, and a fake status whose exit code a file sets. */
function workspace(folderName = 'data', bedrock: BedrockChoice = DEFAULT_BEDROCK) {
  const root = mkdtempSync(join(tmpdir(), 'amyg-shell-'));
  CLEANUP.push(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const dir = join(root, folderName);
  const bin = join(root, 'bin');
  mkdirSync(dir);
  mkdirSync(bin);
  const claude = join(bin, 'claude');
  writeFileSync(
    claude,
    `#!/usr/bin/env node
const env = Object.fromEntries(${JSON.stringify(WATCHED)}.map((name) => [name, process.env[name] ?? null]));
console.log(JSON.stringify({ args: process.argv.slice(2), env }));
process.exitCode = Number(process.env.FAKE_EXIT ?? 0);
`,
  );
  chmodSync(claude, 0o755);
  const status = join(root, 'status.mjs');
  writeFileSync(
    status,
    `import { readFileSync } from 'node:fs';
let code = 0;
try { code = Number(readFileSync(process.env.AMYGDALA_DIR + '/status-code', 'utf8')); } catch {}
process.exit(process.argv[2] === 'status' ? code : 9);
`,
  );
  const fn = shellFunction({ dir, port: 47_070, node: process.execPath, entry: status, bedrock });
  const settings = JSON.stringify(claudeSettings({ dir, node: process.execPath, entry: status }));
  const run = (
    shell: string,
    script: string,
    args: readonly string[] = [],
    env: Record<string, string> = {},
    prelude = fn,
  ) => {
    const result = spawnSync(
      shell,
      [...(SHELL_ARGS[shell] ?? []), `${prelude}\n${script}`, shell, ...args],
      {
        encoding: 'utf8',
        env: { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: root, ...env },
      },
    );
    const seen =
      result.stdout === ''
        ? undefined
        : (JSON.parse(result.stdout) as { args: string[]; env: Record<string, string | null> });
    return { status: result.status, stderr: result.stderr, seen };
  };
  return {
    root,
    bin,
    dir,
    fn,
    run,
    settings,
    notRunning: () => {
      writeFileSync(join(dir, 'status-code'), '3');
    },
  };
}

test('should turn Remote Control and claude.ai connectors off by the keys measured on 11-22', () => {
  expect(CLAUDE_SETTINGS).toEqual({
    remoteControlAtStartup: false,
    disableRemoteControl: true,
    disableClaudeAiConnectors: true,
  });
});

describe.each(['zsh', 'bash'])('the claude shell function in %s', (shell) => {
  test('should run claude through the proxy with every argument intact', () => {
    const { dir, run, settings } = workspace();
    const { status, seen } = run(shell, 'claude "$@"', ['a', 'b c', '']);
    expect(status).toBe(0);
    expect(seen?.args).toEqual(['--settings', settings, 'a', 'b c', '']);
    expect(seen?.env).toMatchObject({
      HTTPS_PROXY: 'http://127.0.0.1:47070',
      https_proxy: 'http://127.0.0.1:47070',
      NODE_EXTRA_CA_CERTS: join(dir, CA_FILE),
      ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
      DISABLE_FEEDBACK_COMMAND: '1',
      CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1',
      DISABLE_ERROR_REPORTING: '1',
    });
  });

  test('should refuse when the proxy is not running, never running claude', () => {
    const { run, notRunning } = workspace();
    notRunning();
    const { status, stderr, seen } = run(shell, 'claude x');
    expect([status, seen]).toEqual([1, undefined]);
    expect(stderr).toMatch(/^amygdala is not running, so claude would not be protected/);
  });

  test.each([
    ['NO_PROXY', 'api.anthropic.com', true],
    ['no_proxy', '*', true],
    ['CLAUDE_CODE_USE_BEDROCK', '0', true],
    ['CLAUDE_CODE_USE_BEDROCK', 'false', true],
    ['CLAUDE_CODE_USE_VERTEX', 'true', false],
    ['ANTHROPIC_BASE_URL', 'https://example.test', false],
  ])('should strip NO_PROXY and refuse a route around amygdala: %s=%s', (name, value, runs) => {
    const { run } = workspace();
    const { status, stderr, seen } = run(
      shell,
      'export ' + name + '=' + `'${value}'` + '\nclaude x',
    );
    if (runs) {
      expect([status, seen?.env[name]]).toEqual([0, null]);
    } else {
      expect([status, seen]).toEqual([1, undefined]);
      expect(stderr).toBe(
        `${name} is on, which would send claude around amygdala: use command claude for that session\n`,
      );
    }
  });

  test('should leave command claude unprotected', () => {
    const { run } = workspace();
    const { seen } = run(shell, 'command claude x');
    expect([seen?.args, seen?.env.HTTPS_PROXY]).toEqual([['x'], null]);
  });

  test('should quote a data folder with spaces and a quote', () => {
    const { dir, run, notRunning } = workspace("my data's folder");
    const ran = run(shell, 'claude x');
    notRunning();
    const refused = run(shell, 'claude x');
    expect([ran.status, ran.seen?.env.NODE_EXTRA_CA_CERTS]).toEqual([0, join(dir, CA_FILE)]);
    expect(refused.status).toBe(1);
  });
});

// #76: Bedrock steps aside by default, or refuses when the config says so. Rows are #76's.
const CHOICES: BedrockChoice[] = ['without-amygdala', 'refuse'];
const both = <T>(values: readonly T[]) =>
  values.flatMap((value) => CHOICES.map((choice) => ({ value, choice })));
const note = (dir: string) =>
  `amygdala: Bedrock is on, so this session runs on Bedrock without amygdala (to refuse instead: bedrock = "refuse" under [claude] in ${join(dir, CONFIG_FILE)})\n`;
const refusal = (dir: string) =>
  `CLAUDE_CODE_USE_BEDROCK is on, and this config refuses Bedrock (bedrock = "refuse" under [claude] in ${join(dir, CONFIG_FILE)}). For this session only: command claude\n`;
// The caller's own proxy, which stepping aside must leave as it is.
const CALLER = { HTTPS_PROXY: 'http://corp.example:3128', NO_PROXY: 'corp.example' };

describe.each(['zsh', 'bash'])('Bedrock in the claude function in %s', (shell) => {
  test.each(['1', 'true', 'TRUE'])(
    'steps aside with a note when Bedrock is %s, running claude as command claude would (1, 2)',
    (value) => {
      // Arrange
      const { dir, run } = workspace();

      // Act
      const { status, stderr, seen } = run(shell, 'claude "$@"', ['a', 'b c', ''], {
        ...CALLER,
        CLAUDE_CODE_USE_BEDROCK: value,
        FAKE_EXIT: '7',
      });

      // Assert: claude's own exit code, arguments and environment, and the note.
      expect([status, stderr]).toEqual([7, note(dir)]);
      expect(seen?.args).toEqual(['a', 'b c', '']);
      expect(seen?.env).toMatchObject({
        ...CALLER,
        CLAUDE_CODE_USE_BEDROCK: value,
        https_proxy: null,
        NODE_EXTRA_CA_CERTS: null,
        ENABLE_CLAUDEAI_MCP_SERVERS: null,
        DISABLE_ERROR_REPORTING: null,
      });
    },
  );

  test('refuses when the config says refuse, never running claude (3)', () => {
    const { dir, run } = workspace('data', 'refuse');
    const { status, stderr, seen } = run(shell, 'claude x', [], { CLAUDE_CODE_USE_BEDROCK: '1' });
    expect([status, stderr, seen]).toEqual([1, refusal(dir), undefined]);
  });

  test('steps aside even with amygdala stopped (4)', () => {
    const { dir, run, notRunning } = workspace();
    notRunning();
    const { status, stderr, seen } = run(shell, 'claude x', [], { CLAUDE_CODE_USE_BEDROCK: '1' });
    expect([status, stderr, seen?.args]).toEqual([0, note(dir), ['x']]);
  });

  test.each(both(['', '0', 'false', 'FALSE']))(
    'takes the protected path when Bedrock is "$value", under $choice (5)',
    ({ value, choice }) => {
      const { run, settings } = workspace('data', choice);
      const { status, stderr, seen } = run(shell, 'claude x', [], {
        ...CALLER,
        CLAUDE_CODE_USE_BEDROCK: value,
      });
      expect([status, stderr, seen?.args]).toEqual([0, '', ['--settings', settings, 'x']]);
      expect(seen?.env).toMatchObject({
        HTTPS_PROXY: 'http://127.0.0.1:47070',
        NO_PROXY: null,
        CLAUDE_CODE_USE_BEDROCK: null,
      });
    },
  );

  test.each(both(['yes', 'on', '2']))(
    'refuses Bedrock "$value" as unclear, under $choice (6)',
    ({ value, choice }) => {
      const { run } = workspace('data', choice);
      const { status, stderr, seen } = run(shell, 'claude x', [], {
        CLAUDE_CODE_USE_BEDROCK: value,
      });
      expect([status, stderr, seen]).toEqual([
        1,
        `CLAUDE_CODE_USE_BEDROCK=${value} is unclear: set 1 for Bedrock or 0 for amygdala\n`,
        undefined,
      ]);
    },
  );

  test.each(
    both(['CLAUDE_CODE_USE_VERTEX', 'ANTHROPIC_BASE_URL']).flatMap((row) => [
      { ...row, bedrock: '' },
      { ...row, bedrock: '1' },
    ]),
  )('refuses $value, with Bedrock "$bedrock", under $choice (7)', ({ value, choice, bedrock }) => {
    const { run } = workspace('data', choice);
    const { status, stderr, seen } = run(shell, 'claude x', [], {
      [value]: 'https://example.test',
      CLAUDE_CODE_USE_BEDROCK: bedrock,
    });
    expect([status, stderr, seen]).toEqual([
      1,
      `${value} is on, which would send claude around amygdala: use command claude for that session\n`,
      undefined,
    ]);
  });
});

// #78: a broken setup leaves a claude that refuses, never the plain program. Rows are #78's.
const failed = (reason: string) =>
  `amygdala shell-init failed, so claude is off (command claude runs unprotected): ${reason}\n`;
const FALLBACK =
  "amygdala didn't run when this shell started, so claude is off (command claude runs unprotected)\n";
const BROKEN: { name: string; breakIt: (folder: Folder) => Folder }[] = [
  {
    name: 'a missing data folder',
    breakIt: (folder) => ({ ...folder, dir: join(folder.dir, 'x') }),
  },
  {
    name: 'a missing config',
    breakIt: (folder) => {
      rmSync(join(folder.dir, CONFIG_FILE));
      return folder;
    },
  },
  {
    name: 'invalid TOML',
    breakIt: (folder) => {
      writeFileSync(join(folder.dir, CONFIG_FILE), 'port = [');
      return folder;
    },
  },
  {
    name: 'a bad value',
    breakIt: (folder) => {
      writeFileSync(
        join(folder.dir, CONFIG_FILE),
        `${CONFIG(folder.port)}[claude]\nbedrock = "yes"\n`,
      );
      return folder;
    },
  },
];

describe.each(['zsh', 'bash'])('a failed shell-init in %s', (shell) => {
  test.each(BROKEN)(
    'prints a claude that refuses with the reason, for $name, and still exits 1 (1)',
    async ({ breakIt }) => {
      // Arrange
      const folder = breakIt(await dataFolder());
      const { run } = workspace();

      // Act: what eval would define, then claude.
      const outcome = await main(['shell-init', shell], mainDeps(folder));
      const used = run(shell, 'claude x', [], {}, outcome.stdout);

      // Assert
      const reason = outcome.stderr.replace(/^amygdala shell-init: /, '').replace(/\n$/, '');
      expect([outcome.exitCode, outcome.stderr]).toEqual([1, `amygdala shell-init: ${reason}\n`]);
      expect([used.status, used.stderr, used.seen]).toEqual([1, failed(reason), undefined]);
    },
  );

  test('prints a reason with quotes, $(...) and backticks literally, running nothing (5)', async () => {
    // Arrange: a data folder whose name would run commands if it were pasted in unquoted.
    const folder = await dataFolder();
    const { root, run } = workspace();
    const marker = join(root, 'ran');
    const dir = join(root, `it's "q" $(touch ${marker}) \`touch ${marker}\``);

    // Act
    const outcome = await main(['shell-init', shell], mainDeps({ ...folder, dir }));
    const used = run(shell, 'claude x', [], {}, outcome.stdout);

    // Assert
    expect(used.status).toBe(1);
    expect(used.stderr).toContain(dir);
    expect(existsSync(marker)).toBe(false);
  });
});

/** An amygdala on PATH that behaves as `mode` says, for the setup line to run. */
function fakeAmygdala(bin: string, mode: string, protectedFunction: string) {
  const scripts: Record<string, string> = {
    working: `cat <<'AMYG_EOF'\n${protectedFunction}AMYG_EOF\n`,
    broken: `cat <<'AMYG_EOF'\n${refusingFunction('a broken config')}AMYG_EOF\necho 'amygdala shell-init: a broken config' >&2\nexit 1\n`,
    crashing: "echo 'TypeError: boom' >&2\nexit 1\n",
    'given a usage error': "echo 'amygdala shell-init: name a shell' >&2\nexit 2\n",
  };
  const script = scripts[mode];
  if (script === undefined) return;
  writeFileSync(join(bin, 'amygdala'), `#!/bin/sh\n${script}`);
  chmodSync(join(bin, 'amygdala'), 0o755);
}

describe.each(['zsh', 'bash'])('the setup line in %s', (shell) => {
  test.each([
    { mode: 'working', claude: 'protected' },
    { mode: 'broken', claude: 'refused with its reason' },
    { mode: 'missing', claude: 'refused by the fallback' },
    { mode: 'crashing', claude: 'refused by the fallback' },
    { mode: 'given a usage error', claude: 'refused by the fallback' },
  ])('with amygdala $mode, claude is $claude (4)', ({ mode }) => {
    // Arrange: only this test's amygdala, the fake claude and node on PATH.
    const { root, bin, fn, run, settings } = workspace();
    const amygdalaBin = join(root, 'amygdala-bin');
    const nodeBin = join(root, 'node-bin');
    mkdirSync(amygdalaBin);
    mkdirSync(nodeBin);
    symlinkSync(process.execPath, join(nodeBin, 'node'));
    fakeAmygdala(amygdalaBin, mode, fn);

    // Act
    const used = run(
      shell,
      'claude x',
      [],
      { PATH: `${amygdalaBin}:${bin}:${nodeBin}:/usr/bin:/bin` },
      setupLine(shell),
    );

    // Assert
    if (mode === 'working') {
      expect([used.status, used.stderr, used.seen?.args]).toEqual([
        0,
        '',
        ['--settings', settings, 'x'],
      ]);
    } else {
      expect([used.status, used.seen]).toEqual([1, undefined]);
      expect(used.stderr.endsWith(mode === 'broken' ? failed('a broken config') : FALLBACK)).toBe(
        true,
      );
    }
  });
});

describe('amygdala shell-init', () => {
  test('should print a function with the data folder baked in', async () => {
    const folder = await dataFolder();
    const outcome = await main(['shell-init', 'zsh'], mainDeps(folder));
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toMatch(/^claude\(\) \{\n/);
    for (const part of [
      `AMYGDALA_DIR='${folder.dir}'`,
      `HTTPS_PROXY='http://127.0.0.1:${String(folder.port)}'`,
      `NODE_EXTRA_CA_CERTS='${join(folder.dir, CA_FILE)}'`,
      `'${process.execPath}' '/nonexistent/cli.js' status`,
      `--settings ${quoted(JSON.stringify(claudeSettings({ dir: folder.dir, node: process.execPath, entry: '/nonexistent/cli.js' })))} "$@"`,
    ]) {
      expect(outcome.stdout).toContain(part);
    }
  });

  test.each([
    [[], 2, /^amygdala shell-init: name a shell, zsh or bash/],
    [['fish'], 2, /^amygdala shell-init: name a shell/],
    [['zsh', '--now'], 2, /unknown option "--now"/],
  ])(
    'should refuse an unknown shell or a folder without a config: %j',
    async (args, code, message) => {
      const folder = await dataFolder();
      const outcome = await main(['shell-init', ...args], mainDeps(folder));
      expect([outcome.exitCode, outcome.stdout, outcome.stderr]).toEqual([
        code,
        '',
        expect.stringMatching(message) as unknown,
      ]);
    },
  );

  test.each([
    { setting: '', says: 'runs on Bedrock without amygdala', not: 'this config refuses Bedrock' },
    {
      setting: '[claude]\nbedrock = "refuse"\n',
      says: 'this config refuses Bedrock',
      not: 'command claude "$@"',
    },
  ])('bakes in the Bedrock setting: "$says" (9)', async ({ setting, says, not }) => {
    const folder = await dataFolder();
    writeFileSync(join(folder.dir, CONFIG_FILE), `${CONFIG(folder.port)}${setting}`);
    const outcome = await main(['shell-init', 'zsh'], mainDeps(folder));
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain(says);
    expect(outcome.stdout).not.toContain(not);
  });

  test('shows the setup line in --help and in the "name a shell" error (6)', async () => {
    const folder = await dataFolder();
    const help = await main(['--help'], mainDeps(folder));
    const unnamed = await main(['shell-init'], mainDeps(folder));
    expect(help.stdout).toContain(setupLine('zsh'));
    expect(unnamed.stdout).toBe('');
    expect(unnamed.stderr).toContain(setupLine('zsh'));
  });

  test('should report a data folder without a config', async () => {
    const folder = await dataFolder();
    rmSync(join(folder.dir, CONFIG_FILE));
    const outcome = await main(['shell-init', 'zsh'], mainDeps(folder));
    expect([outcome.exitCode, outcome.stderr]).toEqual([
      1,
      expect.stringMatching(/^amygdala shell-init: .*no config here/) as unknown,
    ]);
  });
});
