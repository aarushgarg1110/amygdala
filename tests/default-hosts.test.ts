import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  CONFIG_FILE,
  DEFAULT_CONFIG,
  DEFAULT_INTERCEPT_HOSTS,
  loadInterceptHosts,
} from '../src/config.ts';
import { run } from '../src/run.ts';
import { depsFor } from './deps.ts';
import { MemoryStore } from './memory-store.ts';

const FOUR = [
  'api.anthropic.com',
  'mcp-proxy.anthropic.com',
  'claude.ai',
  'http-intake.logs.us5.datadoghq.com',
];
const DIRS: string[] = [];
afterEach(() => {
  for (const dir of DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The intercept hosts a data folder holding `config` resolves to. */
function hostsOf(config: string): readonly string[] {
  const dir = mkdtempSync(join(tmpdir(), 'amygdala-hosts-'));
  DIRS.push(dir);
  writeFileSync(join(dir, CONFIG_FILE), config);
  return loadInterceptHosts(dir);
}

describe('default intercept hosts and help (#150)', () => {
  test('intercepts downloads.claude.ai by default and writes it into a new config (D1)', () => {
    // Act
    const written = hostsOf(DEFAULT_CONFIG);

    // Assert
    expect(DEFAULT_INTERCEPT_HOSTS).toEqual([
      'api.anthropic.com',
      'mcp-proxy.anthropic.com',
      'claude.ai',
      'code.claude.com',
      'platform.claude.com',
      'downloads.claude.ai',
      'http-intake.logs.us5.datadoghq.com',
      'daily-cloudcode-pa.googleapis.com',
      'cloudcode-pa.googleapis.com',
      'aicode.googleapis.com',
      'play.googleapis.com',
      'safebrowsing.googleapis.com',
      'antigravity-cli-auto-updater-974169037036.us-central1.run.app',
    ]);
    expect(written).toEqual(DEFAULT_INTERCEPT_HOSTS);
  });

  test('leaves an existing config that lists its own hosts unchanged (D3)', () => {
    // Act
    const hosts = hostsOf(
      `[proxy]\nintercept_hosts = [${FOUR.map((host) => `"${host}"`).join(', ')}]\n`,
    );

    // Assert
    expect(hosts).toEqual(FOUR);
  });

  test('no longer calls itself pre-alpha in --help (D4)', () => {
    // Act
    const help = run(['--help'], { ...depsFor(new MemoryStore()), env: {} }).stdout;

    // Assert
    expect(help).toContain(
      '\nKeeps confidential strings out of what Claude Code and Antigravity CLI (agy) send upstream.\n',
    );
    expect(help).not.toMatch(/pre-alpha|nothing works/i);
  });

  test('includes platform.claude.com in default intercept hosts (#168)', () => {
    expect(DEFAULT_INTERCEPT_HOSTS).toContain('platform.claude.com');
    expect(hostsOf(DEFAULT_CONFIG)).toContain('platform.claude.com');
  });
});
