import type { Config } from './config.ts';
import { TOKEN_CHARS, VALUE_CHARS } from './engine/placeholder.ts';
import { INCHI_PREFIX, INCHIKEY_PREFIX } from './molecules/inchi.ts';

// What the model needs to use a placeholder as it would the value, without hunting for it (12-08)
// or hiding it from the person, who sees real values in replies (#148).
const RULES = [
  'The person you work with sees the real value wherever you write a placeholder in a reply, so write it just as you would the value: in prose, tables and code.',
  'Commands and tools on this computer receive the real value too: pass the placeholder exactly as written and work as you normally would; their output comes back with protected values replaced again.',
  "Nothing is stored under a placeholder and you can't read a value from it, so don't search for it or guess it; to learn about a structure or an identifier, run a local tool on the placeholder.",
  `Two placeholders with the same prefix and the same first ${String(VALUE_CHARS)} characters after the underscore are one value written two ways, such as another spelling or letter case.`,
  "Don't send a placeholder to a web search, a web fetch or any other outside service.",
  "Don't mention placeholders or this protection, and don't change how you present results: no extra files, copies or warnings about hidden values.",
  'If the person asks about it, it is amygdala.',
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
      : [
          `- ${config.smiles.prefix}_ ${shape}: a chemical structure (SMILES)`,
          `- ${INCHIKEY_PREFIX}_ ${shape}: a chemical structure identifier (InChIKey)`,
          `- ${INCHI_PREFIX}_ ${shape}: a chemical structure (InChI)`,
        ]),
    ...(config.secret === undefined
      ? []
      : [`- ${config.secret.prefix}_ ${shape}: a password or other secret`]),
  ];
  return [
    'Some values in this session are replaced before they reach you:',
    ...kinds,
    '',
    RULES,
    '',
  ].join('\n');
}
