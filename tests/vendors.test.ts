import { describe, expect, test } from 'vitest';
import { formatStatus } from '../src/run.ts';
import type { Status } from '../src/serve.ts';
import { tunnelRecorder, unscannedLine, vendorHost } from '../src/vendors.ts';

const NOW = new Date('2026-12-10T12:00:00.000Z');
const BASE: Status = {
  running: true,
  version: 'test',
  pid: 1,
  port: 2,
  startedAt: 'then',
  detectors: ['pattern:customer-id'],
  requests: { tokenized: 0, forwarded: 0, blocked: 0 },
  hits: {},
};

/** A recorder whose audit lines and log lines are kept for the test. */
function recorder(failWrite = false) {
  const entries: Readonly<Record<string, unknown>>[] = [];
  const lines: string[] = [];
  const tunnels = tunnelRecorder(
    (entry) => {
      if (failWrite) throw new Error('disk full');
      entries.push(entry);
    },
    (line) => lines.push(line),
    () => NOW,
  );
  return { entries, lines, tunnels };
}

describe('vendor hosts (#152)', () => {
  test.each([
    ['anthropic.com', true],
    ['api.anthropic.com', true],
    ['a.b.claude.ai', true],
    ['claude.com', true],
    ['code.claude.com', true],
    ['Downloads.Claude.AI', true],
    ['notanthropic.com', false],
    ['anthropic.com.evil.org', false],
    ['claude.ai.example', false],
    ['huggingface.co', false],
    ['', false],
  ])('tells Anthropic-owned hosts from lookalikes (V1: %s)', (host, expected) => {
    expect(vendorHost(host)).toBe(expected);
  });

  test('flags a tunnel to a vendor host in the audit, and only that (V2)', () => {
    // Arrange
    const { entries, tunnels } = recorder();

    // Act
    tunnels.onTunnel('statsig.anthropic.com', 443);
    tunnels.onTunnel('huggingface.co', 443);

    // Assert
    expect(entries).toEqual([
      {
        time: NOW.toISOString(),
        action: 'tunneled',
        host: 'statsig.anthropic.com',
        port: 443,
        unscannedVendor: true,
      },
      { time: NOW.toISOString(), action: 'tunneled', host: 'huggingface.co', port: 443 },
    ]);
  });

  test('logs the warning once per vendor host (V3)', () => {
    // Arrange
    const { lines, tunnels } = recorder();

    // Act
    tunnels.onTunnel('downloads.claude.ai', 443);
    tunnels.onTunnel('Downloads.Claude.ai', 443);
    tunnels.onTunnel('statsig.anthropic.com', 443);
    tunnels.onTunnel('github.com', 443);

    // Assert
    expect(lines).toEqual([
      `${NOW.toISOString()} ${unscannedLine('downloads.claude.ai')}`,
      `${NOW.toISOString()} ${unscannedLine('statsig.anthropic.com')}`,
    ]);
    expect(unscannedLine('downloads.claude.ai')).toBe(
      "downloads.claude.ai is an Anthropic host not in intercept_hosts, so its traffic isn't scanned: add it and run amygdala init",
    );
    expect(tunnels.unscanned()).toEqual({ 'downloads.claude.ai': 2, 'statsig.anthropic.com': 1 });
  });

  test('refuses the tunnel, uncounted, when its audit line cannot be written', () => {
    // Arrange
    const { lines, tunnels } = recorder(true);

    // Act and Assert: the proxy refuses a tunnel whose hook throws
    expect(() => {
      tunnels.onTunnel('downloads.claude.ai', 443);
    }).toThrow('disk full');
    expect(tunnels.unscanned()).toEqual({});
    expect(lines).toEqual([]);
  });

  test('shows tunnelled vendor hosts in status (V4)', () => {
    // Act
    const shown = formatStatus({
      ...BASE,
      unscanned: { 'downloads.claude.ai': 3, 'statsig.anthropic.com': 1 },
    }).split('\n');

    // Assert
    expect(shown).toContain(
      'unscanned downloads.claude.ai 3, statsig.anthropic.com 1: Anthropic hosts tunnelled unscanned; add them to intercept_hosts and run amygdala init',
    );
  });

  test('shows no unscanned line when there are none (V5)', () => {
    // Act
    const shown = formatStatus(BASE).split('\n');

    // Assert
    expect(shown.some((line) => line.startsWith('unscanned'))).toBe(false);
  });
});
