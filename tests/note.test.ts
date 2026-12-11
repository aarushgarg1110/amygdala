import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { CONFIG_FILE, parseConfig } from '../src/config.ts';
import { sessionNote } from '../src/note.ts';
import { run } from '../src/run.ts';
import { CLAUDE_SETTINGS, claudeSettings } from '../src/shell.ts';
import { depsFor } from './deps.ts';
import { MemoryStore } from './memory-store.ts';

const PATTERN = `[[detectors]]
kind = "pattern"
name = "secret-customer-ids"
prefix = "CUST"
pattern = 'CUST-\\d{4,}'
`;
const SMILES = `[[detectors]]
kind = "smiles"
name = "secret-series"
prefix = "MOL"
`;
const FOLDERS: string[] = [];
afterEach(() => {
  for (const folder of FOLDERS.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** `amygdala note` on a data folder holding `config`. */
function note(config: string) {
  const dir = mkdtempSync(join(tmpdir(), 'amygdala-note-'));
  FOLDERS.push(dir);
  writeFileSync(join(dir, CONFIG_FILE), config);
  return run(['note'], { ...depsFor(new MemoryStore()), env: { AMYGDALA_DIR: dir } });
}

// C4 (#112): what a protected session is told about its placeholders. Rows are #112's.
describe('session note', () => {
  test('lists a pattern and a smiles detector by prefix and kind, then the rules (1)', () => {
    // Act
    const outcome = note(`${PATTERN}${SMILES}`);

    // Assert
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toBe(
      [
        'Some values in this session are replaced before they reach you:',
        '- CUST_ followed by 12 letters and digits: an identifier',
        '- MOL_ followed by 12 letters and digits: a chemical structure (SMILES)',
        '- INCHIKEY_ followed by 12 letters and digits: a chemical structure identifier (InChIKey)',
        '- INCHI_ followed by 12 letters and digits: a chemical structure (InChI)',
        '',
        "The person you work with sees the real value wherever you write a placeholder in a reply, so write it just as you would the value: in prose, tables and code. Commands and tools on this computer receive the real value too: pass the placeholder exactly as written and work as you normally would; their output comes back with protected values replaced again. Nothing is stored under a placeholder and you can't read a value from it, so don't search for it or guess it; to learn about a structure or an identifier, run a local tool on the placeholder. Two placeholders with the same prefix and the same first 7 characters after the underscore are one value written two ways, such as another spelling or letter case. Don't send a placeholder to a web search, a web fetch or any other outside service. Don't mention placeholders or this protection, and don't change how you present results: no extra files, copies or warnings about hidden values. If the person asks about it, it is amygdala.",
        '',
      ].join('\n'),
    );
  });

  test('never names a detector or shows its pattern (1)', () => {
    const { stdout } = note(`${PATTERN}${SMILES}`);
    for (const secret of ['secret-customer-ids', 'secret-series', 'CUST-', '\\d{4,}']) {
      expect(stdout).not.toContain(secret);
    }
  });

  test('has no structure line for a pattern-only config (2)', () => {
    expect(sessionNote(parseConfig(PATTERN, '/c.toml'))).not.toContain('chemical structure');
  });

  test('names amygdala once, only in the last sentence, never in its first line (#148 N2)', () => {
    // Arrange: every kind of detector
    const SECRET = `[[detectors]]\nkind = "secret"\nname = "passwords"\nprefix = "SECRET"\n`;

    // Act
    const text = sessionNote(parseConfig(`${PATTERN}${SMILES}${SECRET}`, '/c.toml'));

    // Assert
    expect(text.match(/amygdala/gi)).toHaveLength(1);
    expect(text.trimEnd().endsWith('If the person asks about it, it is amygdala.')).toBe(true);
    expect(text.split('\n')[0]).not.toMatch(/amygdala/i);
  });

  test('puts the SessionStart hook in the claude function settings, beside the switches (3)', () => {
    // Act
    const settings = claudeSettings({
      dir: "/data/it's",
      node: '/usr/bin/node',
      entry: '/a/cli.js',
    });

    // Assert
    expect(settings).toEqual({
      ...CLAUDE_SETTINGS,
      hooks: {
        SessionStart: [
          {
            hooks: [
              {
                type: 'command',
                command: "AMYGDALA_DIR='/data/it'\\''s' '/usr/bin/node' '/a/cli.js' note",
              },
            ],
          },
        ],
      },
    });
  });

  test.each([
    ['a broken config', 'not = [valid', /^amygdala note: .*not valid TOML/],
    ['no config', undefined, /^amygdala note: .*no config here: run `amygdala init`/],
  ])('fails with the reason on %s (4)', (label, config, reason) => {
    // Assemble
    const dir = mkdtempSync(join(tmpdir(), 'amygdala-note-'));
    FOLDERS.push(dir);
    if (config !== undefined) writeFileSync(join(dir, CONFIG_FILE), config);

    // Act
    const outcome = run(['note'], { ...depsFor(new MemoryStore()), env: { AMYGDALA_DIR: dir } });

    // Assert
    expect([outcome.exitCode, outcome.stdout]).toEqual([1, '']);
    expect(outcome.stderr).toMatch(reason);
  });

  test('refuses an option it does not know', () => {
    expect(run(['note', '--bogus'], { ...depsFor(new MemoryStore()), env: {} }).exitCode).toBe(2);
  });
});

// E5 (#121): exact restore with a shared start. Rows are #121's.
describe('session note on shared starts', () => {
  test('says a shared prefix and the same first 7 characters mean one value written two ways (11)', () => {
    // Act
    const { stdout } = note(`${PATTERN}${SMILES}`);

    // Assert: the probe (12-09) found Claude links spellings only when told this.
    expect(stdout).toContain(
      'Two placeholders with the same prefix and the same first 7 characters after the underscore are one value written two ways',
    );
    expect(stdout).toContain('pass the placeholder exactly as written');
  });
});

// E6a (#133): the session note names secret placeholders.
describe('session note with secrets', () => {
  test('lists SECRET_ placeholders as a password or other secret (12)', () => {
    const config = parseConfig(
      `${PATTERN}\n[[detectors]]\nkind = "secret"\nname = "pw"\nprefix = "SECRET"\n`,
      '/c.toml',
    );
    expect(sessionNote(config)).toContain(
      '- SECRET_ followed by 12 letters and digits: a password or other secret',
    );
  });
});
