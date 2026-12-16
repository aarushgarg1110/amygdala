import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, TomlError } from 'smol-toml';
import { buildDetectors, checkIdentities, type Detector } from './engine/detector.ts';
import type { PatternConfig } from './engine/detectors/pattern.ts';
import { isRecord } from './engine/stream.ts';
import { DEFAULT_SMILES_MODE, SMILES_MODES, type SmilesConfig } from './molecules/smiles.ts';
import {
  DEFAULT_MEDIA_POLICY,
  DOCUMENT_ACTIONS,
  IMAGE_ACTIONS,
  type MediaExplicit,
  type MediaPolicy,
} from './media.ts';
import { trustRule, type TrustOptions } from './engine/trust.ts';
import { defaultInterceptHosts } from './providers/registry.ts';

export const CONFIG_FILE = 'config.toml';

/** The hosts whose traffic is decrypted and scanned; every other host is tunnelled untouched. */
export const DEFAULT_INTERCEPT_HOSTS: readonly string[] = defaultInterceptHosts();
// Every model request goes here, so a config that leaves it out protects nothing.
const API_HOST = 'api.anthropic.com';
/** The proxy's port when the config names none; the dev sandbox sets its own (decision 36). */
export const DEFAULT_PORT = 47_070;
// Below 1024 needs root on macOS; 65535 is the largest TCP port.
const MIN_PORT = 1024;
const MAX_PORT = 65_535;
const PROXY_KEYS = ['intercept_hosts', 'port'];
const CLAUDE_KEYS = ['bedrock'];
const MEDIA_KEYS = ['documents', 'tool_images', 'user_images'];
/** What the `claude` function does when CLAUDE_CODE_USE_BEDROCK is on (decision 37). */
export const BEDROCK_CHOICES = ['without-amygdala', 'refuse'] as const;
export type BedrockChoice = (typeof BEDROCK_CHOICES)[number];
// Bedrock sends prompts to AWS, which keeps none and shares none with the model's maker, and a
// Bedrock-mode Claude Code sends nothing to Anthropic (measured 12-07, #76): so step aside.
export const DEFAULT_BEDROCK: BedrockChoice = 'without-amygdala';
const HOST_NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/** What `amygdala init` writes. Its example detector is commented out, so it won't load until edited. */
export const DEFAULT_CONFIG = `# amygdala configuration. No secrets live here: the key is in the macOS Keychain.

# What to protect. Add at least one detector; amygdala won't start without one.
# [[detectors]]
# kind = "pattern"
# name = "customer-id"
# prefix = "CUST"
# pattern = 'CUST-\\d{4,}'
# ignore_case = false

# Chemical structures written as SMILES. Needs RDKit: npm run add-molecules
# [[detectors]]
# kind = "smiles"
# name = "structure"
# prefix = "MOL"
# mode = "denylist"                  # only listed structures; "all" replaces every one

[restore]
# trusted_tools = ["Read", "Bash"]   # leave out to use the built-in list
trusted_prefixes = []                # e.g. "mcp__plugin_myops_myops__"
# trusted_mcp_servers = []           # e.g. "myops_myops" (for agy call_mcp_tool)

[claude]
# What \`claude\` does when CLAUDE_CODE_USE_BEDROCK is on. Claude Code then sends prompts to
# Amazon Bedrock, not to Anthropic. amygdala can't scan that traffic (each request is signed
# with your AWS key), so it steps aside or refuses.
#   "without-amygdala"  run Claude Code on Bedrock without amygdala, with a one-line note
#   "refuse"            stop and say why; \`command claude\` runs that one session anyway
bedrock = "without-amygdala"

# [media]
# How embedded binary media is handled on model requests.
# Once \`npm run add-vision\` is built, unconfigured documents auto-upgrade to "extract"
# and unconfigured user_images auto-upgrade to "redact" (Hybrid); tool_images stays "strip"
# unless opted in below.
# documents = "strip"                # "strip" | "extract" (PDFKit text) | "allow"
# tool_images = "strip"              # "strip" | "redact"  (Vision OCR)  | "allow"
# user_images = "allow"              # "allow" | "redact"  (Vision OCR)  | "strip"

[proxy]
port = 47070                         # 1024-65535; a second data folder needs its own
intercept_hosts = [
  "api.anthropic.com",
  "mcp-proxy.anthropic.com",
  "claude.ai",
  "code.claude.com",
  "platform.claude.com",
  "downloads.claude.ai",
  "http-intake.logs.us5.datadoghq.com",
  "daily-cloudcode-pa.googleapis.com",
  "cloudcode-pa.googleapis.com",
  "aicode.googleapis.com",
  "play.googleapis.com",
  "safebrowsing.googleapis.com",
  "antigravity-cli-auto-updater-974169037036.us-central1.run.app",
]
`;

/** A `kind = "secret"` entry: Keychain items whose name starts with `servicePrefix` (decision 46). */
export interface SecretConfig {
  readonly kind: 'secret';
  readonly name: string;
  readonly prefix: string;
  readonly servicePrefix: string;
}

/** Where the secret detector looks unless its entry says otherwise. */
export const DEFAULT_SERVICE_PREFIX = 'amygdala-secret/';

export interface Config {
  /** The pattern detectors, built. */
  readonly detectors: readonly Detector[];
  /** The smiles detector's entry: serve builds it once RDKit, the denylist and the key are loaded. */
  readonly smiles: SmilesConfig | undefined;
  /** The secret detector's entry: serve reads its Keychain items before the key. */
  readonly secret: SecretConfig | undefined;
  readonly trust: TrustOptions;
  readonly interceptHosts: readonly string[];
  readonly port: number;
  readonly bedrock: BedrockChoice;
  readonly media: MediaPolicy;
  readonly mediaExplicit: MediaExplicit;
}

/** The config can't be used; the message names the file and the key at fault. */
export class ConfigError extends Error {
  constructor(file: string, message: string, options?: ErrorOptions) {
    super(`${file}: ${message}`, options);
    this.name = 'ConfigError';
  }
}

/** Reads a TOML table's fields by hand, so every unknown key or wrong type names its path. */
class Table {
  readonly file: string;
  readonly path: string;
  readonly #fields: Record<string, unknown>;

  constructor(file: string, path: string, value: unknown, allowed: readonly string[]) {
    this.file = file;
    this.path = path;
    if (!isRecord(value) || Array.isArray(value)) throw this.error('', 'must be a table');
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) throw this.error(key, 'unknown key');
    }
    this.#fields = value;
  }

  error(key: string, message: string, options?: ErrorOptions): ConfigError {
    const at = [this.path, key].filter((part) => part !== '').join('.');
    return new ConfigError(this.file, `${at}: ${message}`, options);
  }

  has(key: string): boolean {
    return this.#fields[key] !== undefined;
  }

  /** The nested table at `key` with only `allowed` keys, or undefined when it is absent. */
  table(key: string, allowed: readonly string[]): Table | undefined {
    if (!this.has(key)) return undefined;
    const path = [this.path, key].filter((part) => part !== '').join('.');
    return new Table(this.file, path, this.#fields[key], allowed);
  }

  string(key: string): string {
    const value = this.#fields[key];
    if (typeof value !== 'string') throw this.error(key, 'must be a string');
    return value;
  }

  boolean(key: string): boolean {
    const value = this.#fields[key];
    if (typeof value !== 'boolean') throw this.error(key, 'must be true or false');
    return value;
  }

  integer(key: string): number {
    const value = this.#fields[key];
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      throw this.error(key, 'must be a whole number');
    }
    return value;
  }

  strings(key: string): string[] {
    const value = this.#fields[key];
    if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
      throw this.error(key, 'must be a list of strings');
    }
    return value;
  }

  /** The value at `key`, which must be one of `choices`. */
  oneOf<Choice extends string>(key: string, choices: readonly Choice[]): Choice {
    const value = this.#fields[key];
    const choice = choices.find((option) => option === value);
    if (choice === undefined) {
      throw this.error(key, `must be ${choices.map((option) => `"${option}"`).join(' or ')}`);
    }
    return choice;
  }

  tables(key: string): unknown[] {
    const value = this.#fields[key] ?? [];
    if (!Array.isArray(value)) throw this.error(key, 'must be a list of [[tables]]');
    return value as unknown[];
  }
}

// The keys each kind of [[detectors]] entry may have.
const DETECTOR_KEYS = {
  pattern: ['kind', 'name', 'prefix', 'pattern', 'ignore_case'],
  smiles: ['kind', 'name', 'prefix', 'mode'],
  secret: ['kind', 'name', 'prefix', 'service_prefix'],
};
const ANY_DETECTOR_KEY = [...new Set(Object.values(DETECTOR_KEYS).flat())];

function entryFrom(
  root: Table,
  entry: unknown,
  i: number,
): PatternConfig | SmilesConfig | SecretConfig {
  const path = `detectors[${String(i)}]`;
  const any = new Table(root.file, path, entry, ANY_DETECTOR_KEY);
  const kind = any.string('kind');
  if (kind === 'pattern') {
    const table = new Table(root.file, path, entry, DETECTOR_KEYS.pattern);
    return {
      kind,
      name: table.string('name'),
      prefix: table.string('prefix'),
      pattern: table.string('pattern'),
      ignoreCase: table.has('ignore_case') && table.boolean('ignore_case'),
    };
  }
  if (kind === 'smiles') {
    const table = new Table(root.file, path, entry, DETECTOR_KEYS.smiles);
    return {
      kind,
      name: table.string('name'),
      prefix: table.string('prefix'),
      mode: table.has('mode') ? table.oneOf('mode', SMILES_MODES) : DEFAULT_SMILES_MODE,
    };
  }
  if (kind === 'secret') {
    const table = new Table(root.file, path, entry, DETECTOR_KEYS.secret);
    return {
      kind,
      name: table.string('name'),
      prefix: table.string('prefix'),
      servicePrefix: table.has('service_prefix')
        ? table.string('service_prefix')
        : DEFAULT_SERVICE_PREFIX,
    };
  }
  throw any.error('kind', `unknown detector kind "${kind}"`);
}

function detectorsFrom(root: Table): Pick<Config, 'detectors' | 'smiles' | 'secret'> {
  const entries = root.tables('detectors');
  if (entries.length === 0) {
    throw new ConfigError(root.file, 'no detectors configured: add a [[detectors]] entry');
  }
  const configs = entries.map((entry, i) => entryFrom(root, entry, i));
  // Entries are checked against the ones before them (duplicates), so the first prefix of the
  // list that fails names the entry at fault.
  configs.forEach((config, i) => {
    try {
      checkIdentities(configs.slice(0, i + 1));
      if (config.kind === 'pattern') buildDetectors([config]);
      else if (configs.slice(0, i).some((earlier) => earlier.kind === config.kind)) {
        throw new Error(`only one ${config.kind} detector is allowed`);
      }
    } catch (error) {
      throw new ConfigError(root.file, `detectors[${String(i)}]: ${(error as Error).message}`, {
        cause: error,
      });
    }
  });
  const patterns = configs.filter((config) => config.kind === 'pattern');
  return {
    detectors: [...buildDetectors(patterns)],
    smiles: configs.find((config) => config.kind === 'smiles'),
    secret: configs.find((config) => config.kind === 'secret'),
  };
}

function trustFrom(root: Table): TrustOptions {
  const table = root.table('restore', ['trusted_tools', 'trusted_prefixes', 'trusted_mcp_servers']);
  if (table === undefined) return {};
  const prefixes = table.has('trusted_prefixes') ? table.strings('trusted_prefixes') : [];
  prefixes.forEach((prefix, i) => {
    try {
      trustRule({ trustedPrefixes: [prefix] });
    } catch (error) {
      throw table.error(`trusted_prefixes[${String(i)}]`, (error as Error).message, {
        cause: error,
      });
    }
  });
  const mcpServers = table.has('trusted_mcp_servers')
    ? table.strings('trusted_mcp_servers')
    : undefined;
  mcpServers?.forEach((server, i) => {
    if (server.trim() === '') {
      throw table.error(`trusted_mcp_servers[${String(i)}]`, 'must not be empty');
    }
  });
  return {
    ...(table.has('trusted_tools') ? { trustedTools: table.strings('trusted_tools') } : {}),
    trustedPrefixes: prefixes,
    ...(mcpServers !== undefined ? { trustedMcpServers: mcpServers } : {}),
  };
}

function hostsFrom(root: Table): string[] {
  const table = root.table('proxy', PROXY_KEYS);
  if (!table?.has('intercept_hosts')) return [...DEFAULT_INTERCEPT_HOSTS];
  // Host names ignore case, so compare and store them in lower case.
  const hosts = table.strings('intercept_hosts').map((host) => host.toLowerCase());
  if (hosts.length === 0) throw table.error('intercept_hosts', 'must not be empty');
  hosts.forEach((host, i) => {
    if (!HOST_NAME.test(host)) {
      throw table.error(
        `intercept_hosts[${String(i)}]`,
        `"${host}" is not a bare host name (no scheme, port or path)`,
      );
    }
  });
  if (!hosts.some((host) => host === API_HOST)) {
    throw table.error('intercept_hosts', `must include ${API_HOST}, which carries every request`);
  }
  return hosts;
}

function portFrom(root: Table): number {
  const table = root.table('proxy', PROXY_KEYS);
  if (!table?.has('port')) return DEFAULT_PORT;
  const port = table.integer('port');
  if (port < MIN_PORT || port > MAX_PORT) {
    throw table.error('port', `must be from ${String(MIN_PORT)} to ${String(MAX_PORT)}`);
  }
  return port;
}

function bedrockFrom(root: Table): BedrockChoice {
  const table = root.table('claude', CLAUDE_KEYS);
  if (!table?.has('bedrock')) return DEFAULT_BEDROCK;
  return table.oneOf('bedrock', BEDROCK_CHOICES);
}

function mediaFrom(root: Table): {
  readonly media: MediaPolicy;
  readonly mediaExplicit: MediaExplicit;
} {
  const table = root.table('media', MEDIA_KEYS);
  if (table === undefined) return { media: DEFAULT_MEDIA_POLICY, mediaExplicit: {} };
  const hasDocs = table.has('documents');
  const hasTool = table.has('tool_images');
  const hasUser = table.has('user_images');
  return {
    media: {
      documents: hasDocs
        ? table.oneOf('documents', DOCUMENT_ACTIONS)
        : DEFAULT_MEDIA_POLICY.documents,
      toolImages: hasTool
        ? table.oneOf('tool_images', IMAGE_ACTIONS)
        : DEFAULT_MEDIA_POLICY.toolImages,
      userImages: hasUser
        ? table.oneOf('user_images', IMAGE_ACTIONS)
        : DEFAULT_MEDIA_POLICY.userImages,
    },
    mediaExplicit: {
      ...(hasDocs ? { documents: true } : {}),
      ...(hasTool ? { toolImages: true } : {}),
      ...(hasUser ? { userImages: true } : {}),
    },
  };
}

/** The top-level table of the TOML in `text`, its keys checked. */
function rootOf(text: string, file: string): Table {
  let document: unknown;
  try {
    document = parse(text);
  } catch (error) {
    if (!(error instanceof TomlError)) throw error;
    // Only the parser's first line: the rest quotes the file, which may hold private patterns.
    const reason = error.message.replace(/\n[\s\S]*$/, '');
    throw new ConfigError(
      file,
      `not valid TOML at line ${String(error.line)}, column ${String(error.column)}: ${reason}`,
      { cause: error },
    );
  }
  return new Table(file, '', document, ['detectors', 'restore', 'claude', 'media', 'proxy']);
}

/** The config in `text`, fully checked; `file` only names where it came from in errors. */
export function parseConfig(text: string, file: string): Config {
  const root = rootOf(text, file);
  return {
    ...detectorsFrom(root),
    trust: trustFrom(root),
    interceptHosts: hostsFrom(root),
    port: portFrom(root),
    bedrock: bedrockFrom(root),
    ...mediaFrom(root),
  };
}

function readConfig(dir: string): { text: string; file: string } {
  const file = join(dir, CONFIG_FILE);
  try {
    return { text: readFileSync(file, 'utf8'), file };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ConfigError(file, 'no config here: run `amygdala init`', { cause: error });
    }
    throw error;
  }
}

/** `<dir>/config.toml`, parsed and checked. */
export function loadConfig(dir: string): Config {
  const { text, file } = readConfig(dir);
  return parseConfig(text, file);
}

/**
 * Only the intercept hosts of `<dir>/config.toml`, with the same checks: `init` needs them before
 * any detector is configured, and a fresh config has none.
 */
export function loadInterceptHosts(dir: string): string[] {
  const { text, file } = readConfig(dir);
  return hostsFrom(rootOf(text, file));
}
