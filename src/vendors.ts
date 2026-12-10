/** Domains the AI vendor owns: a host is the vendor's when it is one of these or under one (#152). */
export const VENDOR_DOMAINS: readonly string[] = ['anthropic.com', 'claude.ai', 'claude.com'];

/** Whether `host` belongs to the vendor; a lookalike such as anthropic.com.evil.org does not. */
export function vendorHost(host: string): boolean {
  const name = host.toLowerCase();
  return VENDOR_DOMAINS.some((domain) => name === domain || name.endsWith(`.${domain}`));
}

/** The log line for the first tunnel to a vendor host. */
export const unscannedLine = (host: string) =>
  `${host} is an Anthropic host not in intercept_hosts, so its traffic isn't scanned: add it and run amygdala init`;

export interface TunnelRecorder {
  /** The proxy's tunnel hook: one audit line per tunnel; if writing it throws, the tunnel is refused. */
  readonly onTunnel: (host: string, port: number) => void;
  /** Tunnels to vendor hosts so far, by host. */
  readonly unscanned: () => Readonly<Record<string, number>>;
}

/** Records every tunnel, and flags, warns about once and counts the ones that reach the vendor. */
export function tunnelRecorder(
  record: (entry: Readonly<Record<string, unknown>>) => void,
  log: (line: string) => void,
  now: () => Date,
): TunnelRecorder {
  const counts: Record<string, number> = {};
  return {
    onTunnel: (host, port) => {
      const time = now().toISOString();
      const vendor = vendorHost(host);
      record({
        time,
        action: 'tunneled',
        host,
        port,
        ...(vendor ? { unscannedVendor: true } : {}),
      });
      if (!vendor) return;
      const name = host.toLowerCase();
      if (counts[name] === undefined) log(`${time} ${unscannedLine(name)}`);
      counts[name] = (counts[name] ?? 0) + 1;
    },
    unscanned: () => ({ ...counts }),
  };
}
