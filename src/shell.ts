import { join } from 'node:path';
import { CA_BUNDLE_FILE, CA_FILE } from './cert-store.ts';
import { CONFIG_FILE, type BedrockChoice } from './config.ts';
import { LISTEN_HOST } from './proxy.ts';

/** The shells `shell-init` writes the function for; both accept the same POSIX function. */
export const SHELLS: readonly string[] = ['zsh', 'bash'];

// Each would send Claude Code somewhere amygdala does not decrypt; the protected path unsets them.
const ROUTES_AROUND = ['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'];
// Refused whatever the config says: amygdala can't tell where they lead.
const REFUSED_ROUTES = ['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_VERTEX'];
const BEDROCK = 'CLAUDE_CODE_USE_BEDROCK';
// Hosts listed here would skip the proxy; the function's claude never sees them.
const BYPASSES = ['NO_PROXY', 'no_proxy'];
// API keys that could route agy around CloudCode; refused and unset in protected agy sessions (#158).
const AGY_REFUSED_ENV = ['GEMINI_API_KEY', 'GOOGLE_API_KEY'];
const AGY_UNSET = [
  ...BYPASSES,
  'ALL_PROXY',
  'all_proxy',
  'HTTP_PROXY',
  'http_proxy',
  ...AGY_REFUSED_ENV,
];

/**
 * Off in a protected session, measured 11-22 on 2.1.330: Remote Control (until B5) and claude.ai
 * connectors, by the documented keys and the older ones together, in one --settings.
 */
export const CLAUDE_SETTINGS = {
  remoteControlAtStartup: false,
  disableRemoteControl: true,
  disableClaudeAiConnectors: true,
};

// R6's switches (feature flags stay on) and the documented connector switch.
const SWITCHES = {
  ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
  DISABLE_FEEDBACK_COMMAND: '1',
  CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1',
  DISABLE_ERROR_REPORTING: '1',
};

/** `text` as one single-quoted shell word: a quote inside becomes '\''. */
export const quoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/**
 * The settings a protected session starts with: the switches, and a SessionStart hook that tells
 * the model what its placeholders are (#112; probe P1: a hook's printed text reaches the model, and
 * it runs beside the user's own SessionStart hooks).
 */
export function claudeSettings({ dir, node, entry }: Pick<ShellTarget, 'dir' | 'node' | 'entry'>) {
  const note = `AMYGDALA_DIR=${quoted(dir)} ${quoted(node)} ${quoted(entry)} note`;
  return {
    ...CLAUDE_SETTINGS,
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: note }] }] },
  };
}

const fallbackStub = (tool: string) =>
  `${tool}() { echo "amygdala didn't run when this shell started, so ${tool} is off (command ${tool} runs unprotected)" >&2; return 1; }`;

/**
 * The line for ~/.zshrc or ~/.bashrc. The refusing stubs come first, so they stay when amygdala
 * can't run at all (not found, a crash); a working shell-init replaces them.
 */
export const setupLine = (shell: string) =>
  `${fallbackStub('claude')}; ${fallbackStub('agy')}; eval "$(amygdala shell-init ${shell})"`;

const refusingStub = (tool: string, reason: string) => {
  const message = `amygdala shell-init failed, so ${tool} is off (command ${tool} runs unprotected): ${reason}`;
  return `${tool}() {
  printf '%s\\n' ${quoted(message)} >&2
  return 1
}
`;
};

/** What shell-init prints when it can't build the protected functions: stubs that say why. */
export function refusingFunction(reason: string): string {
  return `${refusingStub('claude', reason)}${refusingStub('agy', reason)}`;
}

export interface ShellTarget {
  readonly dir: string;
  readonly port: number;
  /** The node and entry point `status` runs with: the ones that ran `shell-init`. */
  readonly node: string;
  readonly entry: string;
  /** What to do when Bedrock is on: `[claude] bedrock` in the config. */
  readonly bedrock: BedrockChoice;
}

/**
 * The Bedrock case: Claude Code reads 1 and true in any case as on (measured 12-07, #76), so only
 * those step aside or refuse; a value Claude Code might read as off would run it unprotected.
 */
function bedrockCase(choice: BedrockChoice, config: string): string {
  const onBedrock =
    choice === 'refuse'
      ? [
          `printf '%s\\n' ${quoted(`${BEDROCK} is on, and this config refuses Bedrock (bedrock = "refuse" under [claude] in ${config}). For this session only: command claude`)} >&2`,
          'return 1',
        ]
      : [
          `printf '%s\\n' ${quoted(`amygdala: Bedrock is on, so this session runs on Bedrock without amygdala (to refuse instead: bedrock = "refuse" under [claude] in ${config})`)} >&2`,
          'command claude "$@"',
          'return',
        ];
  const unclear = `printf '%s\\n' "${BEDROCK}=$(printenv ${BEDROCK}) is unclear: set 1 for Bedrock or 0 for amygdala" >&2`;
  return [
    `  case "$(printenv ${BEDROCK})" in`,
    "    '' | 0 | [Ff][Aa][Ll][Ss][Ee]) ;;",
    '    1 | [Tt][Rr][Uu][Ee])',
    ...onBedrock.map((line) => `      ${line}`),
    '      ;;',
    '    *)',
    `      ${unclear}`,
    '      return 1',
    '      ;;',
    '  esac',
  ].join('\n');
}

/** The `agy` function for zsh and bash: routes Antigravity CLI through amygdala with ca-bundle.pem (#158). */
function agyFunction({ dir, port, node, entry }: Omit<ShellTarget, 'bedrock'>): string {
  const proxy = `http://${LISTEN_HOST}:${String(port)}`;
  const bundle = join(dir, CA_BUNDLE_FILE);
  const unset = AGY_UNSET.map((name) => `-u ${name}`).join(' ');
  const set = [
    `HTTPS_PROXY=${quoted(proxy)}`,
    `https_proxy=${quoted(proxy)}`,
    `SSL_CERT_FILE=${quoted(bundle)}`,
    "ANTIGRAVITY_SENTRY_SAMPLE_RATE='0'",
  ].join(' ');
  const notRunning =
    'amygdala is not running, so agy would not be protected: amygdala start (command agy runs unprotected)';
  const noBundle = `amygdala ${CA_BUNDLE_FILE} is missing in ${dir}: run amygdala init`;
  return `agy() {
  local name arg
  for name in ${AGY_REFUSED_ENV.join(' ')}; do
    case "$(printenv "$name")" in
      '' | 0 | false | FALSE | False) ;;
      *)
        printf '%s\\n' "$name is on, which would send agy around amygdala: use command agy for that session" >&2
        return 1
        ;;
    esac
  done
  if [ "\${1:-}" = "remote-control" ]; then
    printf '%s\\n' 'amygdala refuses agy remote-control because remote traffic leaves this machine outside the proxy: use command agy for that session' >&2
    return 1
  fi
  for arg in "$@"; do
    case "$arg" in
      --) break ;;
      --remote-agent | --remote-agent=* | --remote-control | --remote-control=*)
        printf '%s\\n' "amygdala refuses agy $arg because remote traffic leaves this machine outside the proxy: use command agy for that session" >&2
        return 1
        ;;
    esac
  done
  if ! AMYGDALA_DIR=${quoted(dir)} ${quoted(node)} ${quoted(entry)} status >/dev/null 2>&1; then
    printf '%s\\n' ${quoted(notRunning)} >&2
    return 1
  fi
  if [ ! -f ${quoted(bundle)} ]; then
    printf '%s\\n' ${quoted(noBundle)} >&2
    return 1
  fi
  env ${unset} ${set} agy "$@"
}
`;
}

/**
 * The `claude` and `agy` functions for zsh and bash: protected, refused, or on Bedrock without
 * amygdala as the config chooses; never an unprotected fallback upstream.
 */
export function shellFunction({ dir, port, node, entry, bedrock }: ShellTarget): string {
  const proxy = `http://${LISTEN_HOST}:${String(port)}`;
  const unset = [...BYPASSES, ...ROUTES_AROUND].map((name) => `-u ${name}`).join(' ');
  const set = [
    `HTTPS_PROXY=${quoted(proxy)}`,
    `https_proxy=${quoted(proxy)}`,
    `NODE_EXTRA_CA_CERTS=${quoted(join(dir, CA_FILE))}`,
    ...Object.entries(SWITCHES).map(([name, value]) => `${name}=${quoted(value)}`),
  ].join(' ');
  const notRunning =
    'amygdala is not running, so claude would not be protected: amygdala start (command claude runs unprotected)';
  const claude = `claude() {
  local name
  for name in ${REFUSED_ROUTES.join(' ')}; do
    case "$(printenv "$name")" in
      '' | 0 | false | FALSE | False) ;;
      *)
        printf '%s\\n' "$name is on, which would send claude around amygdala: use command claude for that session" >&2
        return 1
        ;;
    esac
  done
${bedrockCase(bedrock, join(dir, CONFIG_FILE))}
  if ! AMYGDALA_DIR=${quoted(dir)} ${quoted(node)} ${quoted(entry)} status >/dev/null 2>&1; then
    printf '%s\\n' ${quoted(notRunning)} >&2
    return 1
  fi
  env ${unset} ${set} claude --settings ${quoted(JSON.stringify(claudeSettings({ dir, node, entry })))} "$@"
}
`;
  return `${claude}${agyFunction({ dir, port, node, entry })}`;
}
