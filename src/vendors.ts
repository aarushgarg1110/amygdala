import { CLAUDE_VENDOR_DOMAINS } from './providers/claude.ts';
import { PROVIDERS, providerForVendorHost } from './providers/registry.ts';
import type { Provider } from './providers/types.ts';

/** Domains Anthropic owns; kept for callers importing the default domain list (#152). */
export const VENDOR_DOMAINS: readonly string[] = CLAUDE_VENDOR_DOMAINS;

/** Whether `host` belongs to any registered vendor; a lookalike such as anthropic.com.evil.org does not. */
export function vendorHost(host: string, providers: readonly Provider[] = PROVIDERS): boolean {
  return providerForVendorHost(host, providers) !== undefined;
}

/** The log line for the first tunnel to a vendor host. */
export const unscannedLine = (host: string, vendorName = 'Anthropic') => {
  const article = /^[aeiou]/i.test(vendorName) ? 'an' : 'a';
  return `${host} is ${article} ${vendorName} host not in intercept_hosts, so its traffic isn't scanned: add it and run amygdala init`;
};

export interface TunnelRecorder {
  /** The proxy's tunnel hook: one audit line per tunnel; if writing it throws, the tunnel is refused. */
  readonly onTunnel: (host: string, port: number) => void;
  /** Tunnels to vendor hosts so far, by host. */
  readonly unscanned: () => Readonly<Record<string, number>>;
}

/** Records every tunnel, and flags, warns about once and counts the ones that reach a registered vendor. */
export function tunnelRecorder(
  record: (entry: Readonly<Record<string, unknown>>) => void,
  log: (line: string) => void,
  now: () => Date,
  providers: readonly Provider[] = PROVIDERS,
): TunnelRecorder {
  const counts: Record<string, number> = {};
  return {
    onTunnel: (host, port) => {
      const time = now().toISOString();
      const matched = providerForVendorHost(host, providers);
      record({
        time,
        action: 'tunneled',
        host,
        port,
        ...(matched !== undefined ? { unscannedVendor: true } : {}),
      });
      if (matched === undefined) return;
      const name = host.toLowerCase();
      if (counts[name] === undefined) log(`${time} ${unscannedLine(name, matched.vendorName)}`);
      counts[name] = (counts[name] ?? 0) + 1;
    },
    unscanned: () => ({ ...counts }),
  };
}
