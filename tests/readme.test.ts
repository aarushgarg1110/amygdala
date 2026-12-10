import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { run } from '../src/run.ts';
import { depsFor } from './deps.ts';
import { MemoryStore } from './memory-store.ts';

const ROOT = join(import.meta.dirname, '..');
const README = readFileSync(join(ROOT, 'README.md'), 'utf8');
const HELP = run(['--help'], { ...depsFor(new MemoryStore()), env: {} }).stdout;

// F1 (#114): the README. Rows are #114's.
describe('README', () => {
  test('names only commands and options amygdala --help lists (1)', () => {
    const named = new Set(
      [...README.matchAll(/`amygdala ([a-z-]+)/g)].map((match) => String(match[1])),
    );
    expect(named.size).toBeGreaterThan(5);
    for (const command of named) expect(HELP).toMatch(new RegExp(`^ {2}${command}\\b`, 'm'));
  });

  test('links only to files that exist (3)', () => {
    const links = [...README.matchAll(/\]\(([^)#:]+)\)/g)].map((match) => String(match[1]));
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) expect(existsSync(join(ROOT, link))).toBe(true);
  });

  test('says replies show the real values and Claude does not mention the protection (#148 N5)', () => {
    const told = /- \*\*Claude is told\.\*\*[^]*?(?=\n- \*\*)/.exec(README)?.[0] ?? '';
    expect(told).toContain('you see the real values in its replies');
    expect(told).toContain("doesn't mention the protection");
  });
});
