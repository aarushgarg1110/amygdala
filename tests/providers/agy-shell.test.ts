import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { CA_BUNDLE_FILE } from '../../src/cert-store.ts';
import { ConfigError, DEFAULT_BEDROCK, parseConfig } from '../../src/config.ts';
import { refusingFunction, setupLine, shellFunction } from '../../src/shell.ts';

const DIRS: string[] = [];
afterEach(() => {
  for (const dir of DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SHELL_ARGS: Record<string, readonly string[]> = {
  zsh: ['-f', '-c'],
  bash: ['--noprofile', '--norc', '-c'],
};
const WATCHED = [
  'HTTPS_PROXY',
  'https_proxy',
  'SSL_CERT_FILE',
  'ANTIGRAVITY_SENTRY_SAMPLE_RATE',
  'NO_PROXY',
  'no_proxy',
  'ALL_PROXY',
  'all_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
];

function agyWorkspace(withBundle = true) {
  const root = mkdtempSync(join(tmpdir(), 'amyg-agy-shell-'));
  DIRS.push(root);
  const dir = join(root, 'data');
  const bin = join(root, 'bin');
  mkdirSync(dir);
  mkdirSync(bin);
  if (withBundle) writeFileSync(join(dir, CA_BUNDLE_FILE), 'FAKE-BUNDLE');
  const agy = join(bin, 'agy');
  writeFileSync(
    agy,
    `#!/usr/bin/env node
const env = Object.fromEntries(${JSON.stringify(WATCHED)}.map((k) => [k, process.env[k] ?? null]));
console.log(JSON.stringify({ args: process.argv.slice(2), env }));
`,
  );
  chmodSync(agy, 0o755);
  const status = join(root, 'status.mjs');
  writeFileSync(
    status,
    `import { readFileSync } from 'node:fs';
let code = 0;
try { code = Number(readFileSync(process.env.AMYGDALA_DIR + '/status-code', 'utf8')); } catch {}
process.exit(process.argv[2] === 'status' ? code : 9);
`,
  );
  const fn = shellFunction({
    dir,
    port: 47_070,
    node: process.execPath,
    entry: status,
    bedrock: DEFAULT_BEDROCK,
  });
  const exec = (
    shell: string,
    command: string,
    env: Record<string, string | undefined> = {},
    script = fn,
  ) => {
    const out = spawnSync(shell, [...(SHELL_ARGS[shell] ?? ['-c']), `${script}\n${command}`], {
      encoding: 'utf8',
      env: { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, ...env },
    });
    const trimmed = out.stdout.trim();
    const seen = trimmed.startsWith('{')
      ? (JSON.parse(trimmed) as { args: string[]; env: Record<string, string | null> })
      : undefined;
    return { status: out.status, stderr: out.stderr, seen };
  };
  return { root, dir, exec };
}

describe.each(['zsh', 'bash'])('agy shell wrapper in %s (#158 PR 3)', (shell) => {
  test('emits agy() setting HTTPS_PROXY, SSL_CERT_FILE=ca-bundle.pem, and sentry=0 while unsetting bypass vars', () => {
    const { dir, exec } = agyWorkspace();
    const res = exec(shell, 'agy -p "fix remote-control bug"', {
      NO_PROXY: 'googleapis.com',
      no_proxy: 'googleapis.com',
      ALL_PROXY: 'socks5://127.0.0.1:9999',
      HTTP_PROXY: 'http://127.0.0.1:9999',
    });
    expect([res.status, res.stderr]).toEqual([0, '']);
    expect(res.seen?.args).toEqual(['-p', 'fix remote-control bug']);
    expect(res.seen?.env).toEqual({
      HTTPS_PROXY: 'http://127.0.0.1:47070',
      https_proxy: 'http://127.0.0.1:47070',
      SSL_CERT_FILE: join(dir, CA_BUNDLE_FILE),
      ANTIGRAVITY_SENTRY_SAMPLE_RATE: '0',
      NO_PROXY: null,
      no_proxy: null,
      ALL_PROXY: null,
      all_proxy: null,
      HTTP_PROXY: null,
      http_proxy: null,
      GEMINI_API_KEY: null,
      GOOGLE_API_KEY: null,
    });
  });

  test('refuses agy when amygdala is not running', () => {
    const { dir, exec } = agyWorkspace();
    writeFileSync(join(dir, 'status-code'), '3');
    const res = exec(shell, 'agy -p hi');
    expect([res.status, res.seen]).toEqual([1, undefined]);
    expect(res.stderr).toContain('amygdala is not running, so agy would not be protected');
  });

  test('refuses agy when ca-bundle.pem is missing and points to amygdala init', () => {
    const { exec } = agyWorkspace(false);
    const res = exec(shell, 'agy -p hi');
    expect([res.status, res.seen]).toEqual([1, undefined]);
    expect(res.stderr).toContain(`${CA_BUNDLE_FILE} is missing`);
    expect(res.stderr).toContain('amygdala init');
  });

  test.each(['GEMINI_API_KEY', 'GOOGLE_API_KEY'])('refuses agy when %s is set', (envName) => {
    const { exec } = agyWorkspace();
    const res = exec(shell, 'agy -p hi', { [envName]: 'AIzaFakeKey' });
    expect([res.status, res.seen]).toEqual([1, undefined]);
    expect(res.stderr).toContain(`${envName} is on`);
    expect(res.stderr).toContain('command agy');
  });

  test.each([
    'agy --remote-agent -p hi',
    'agy --remote-agent=true -p hi',
    'agy --remote-control',
    'agy --remote-control=1',
    'agy remote-control start',
  ])('refuses agy with remote bypass flag or subcommand: %s', (cmd) => {
    const { exec } = agyWorkspace();
    const res = exec(shell, cmd);
    expect([res.status, res.seen]).toEqual([1, undefined]);
    expect(res.stderr).toContain('amygdala refuses agy');
    expect(res.stderr).toContain('command agy');
  });

  test('stops flag inspection after -- so literal prompt flags pass through', () => {
    const { exec } = agyWorkspace();
    const res = exec(shell, 'agy -p -- --remote-agent');
    expect([res.status, res.stderr]).toEqual([0, '']);
    expect(res.seen?.args).toEqual(['-p', '--', '--remote-agent']);
  });

  test('refuses agy in setupLine fallback and when shell-init fails', () => {
    const { exec } = agyWorkspace();
    const failed = exec(shell, 'agy -p hi', {}, refusingFunction('broken config'));
    expect([failed.status, failed.seen]).toEqual([1, undefined]);
    expect(failed.stderr).toContain('amygdala shell-init failed, so agy is off');
    expect(failed.stderr).toContain('broken config');

    // Setup line with missing amygdala leaves refusing agy stub active
    const fallback = exec(shell, 'agy -p hi', { PATH: '/usr/bin:/bin' }, setupLine(shell));
    expect([fallback.status, fallback.seen]).toEqual([1, undefined]);
    expect(fallback.stderr).toContain("amygdala didn't run when this shell started, so agy is off");
  });
});

describe('config trusted_mcp_servers (#158 PR 3)', () => {
  const DETECTOR =
    '[[detectors]]\nkind = "pattern"\nname = "id"\nprefix = "CUST"\npattern = "CUST-\\\\d+"\n';

  test('parses and validates [restore] trusted_mcp_servers into config.trust.trustedMcpServers', () => {
    const cfg = parseConfig(
      `${DETECTOR}[restore]\ntrusted_mcp_servers = ["aarush-ops_aarush-ops", "medulla_medulla"]\n`,
      'config.toml',
    );
    expect(cfg.trust.trustedMcpServers).toEqual(['aarush-ops_aarush-ops', 'medulla_medulla']);

    expect(() =>
      parseConfig(`${DETECTOR}[restore]\ntrusted_mcp_servers = [""]\n`, 'config.toml'),
    ).toThrow(ConfigError);
    expect(() =>
      parseConfig(`${DETECTOR}[restore]\ntrusted_mcp_servers = ["   "]\n`, 'config.toml'),
    ).toThrow(/trusted_mcp_servers\[0\]: must not be empty/);
  });
});
