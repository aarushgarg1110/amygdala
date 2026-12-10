import type { Config } from './config.ts';
import { TOKEN_CHARS, VALUE_CHARS } from './engine/placeholder.ts';

// What the model needs to work with a placeholder as it normally would, instead of taking it for
// an ID to look up (12-08: Haiku hunted the disk for one for two minutes).
const RULES = [
  "You never see the real value, and nothing is stored under the placeholder, so don't search for it or guess it.",
  `Two placeholders with the same prefix and the same first ${String(VALUE_CHARS)} characters after the underscore are one value written two ways, such as another spelling or letter case.`,
  'Commands and tools on this computer receive the real value: pass the placeholder exactly as written and work as you normally would.',
  'Their output comes back with protected values replaced again.',
  "Don't send a placeholder to a web search, a web fetch or any other outside service.",
].join(' ');

/**
 * What a protected session is told at its start about its placeholders (#112): each detector by
 * its prefix and the kind of value, never its name or pattern, then how to work with them.
 */
export function sessionNote(config: Pick<Config, 'detectors' | 'smiles' | 'secret'>): string {
  const shape = `followed by ${String(TOKEN_CHARS)} letters and digits`;
  const kinds = [
    ...config.detectors.map((detector) => `- ${detector.prefix}_ ${shape}: an identifier`),
    ...(config.smiles === undefined
      ? []
      : [`- ${config.smiles.prefix}_ ${shape}: a chemical structure (SMILES)`]),
    ...(config.secret === undefined
      ? []
      : [`- ${config.secret.prefix}_ ${shape}: a password or other secret`]),
  ];
  return [
    'amygdala protects this session. Some values were replaced before they reached you:',
    ...kinds,
    '',
    RULES,
    '',
  ].join('\n');
}
