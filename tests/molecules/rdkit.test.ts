import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { loadRDKit, MOLECULES_DIR, MoleculesMissingError } from '../../src/molecules/rdkit.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const json = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
const FOLDERS: string[] = [];

afterEach(() => {
  for (const folder of FOLDERS.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A molecules folder whose @rdkit/rdkit is `source`, to see the loader refuse what it can't use. */
function fakeMolecules(source: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'amygdala-molecules-'));
  FOLDERS.push(dir);
  const pkg = join(dir, 'node_modules', '@rdkit', 'rdkit');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(
    join(pkg, 'package.json'),
    JSON.stringify({ name: '@rdkit/rdkit', main: 'index.js' }),
  );
  writeFileSync(join(pkg, 'index.js'), source);
  return dir;
}

// E1a (#97): RDKit's own install folder and its loader. Rows are #97's.
describe('RDKit install and loader', () => {
  test('loads RDKit from the molecules folder (14)', async () => {
    // Act
    const rdkit = await loadRDKit();
    const mol = rdkit.get_mol('CCO');

    // Assert
    expect(MOLECULES_DIR).toBe(join(ROOT, 'molecules') + '/');
    expect(mol?.get_num_atoms()).toBe(3);
    mol?.delete();
  });

  test('throws MoleculesMissingError when the molecules folder has no RDKit (14)', async () => {
    // Assemble
    const empty = mkdtempSync(join(tmpdir(), 'amygdala-molecules-'));
    FOLDERS.push(empty);

    // Act and assert
    await expect(loadRDKit(empty)).rejects.toThrow(MoleculesMissingError);
    await expect(loadRDKit(empty)).rejects.toThrow(
      'RDKit is not installed: run npm run add-molecules',
    );
  });

  test.each([
    ['no init function', 'module.exports = 42;', /has no init function/],
    ['a module without get_mol', 'module.exports = async () => ({});', /lacks a function/],
  ])('refuses an @rdkit/rdkit with %s', async (label, source, reason) => {
    await expect(loadRDKit(fakeMolecules(source))).rejects.toThrow(reason);
  });

  test('pins exactly @rdkit/rdkit 2026.9.3 in its own lockfile and keeps it out of the root install (14)', () => {
    // Act
    const molecules = json(join(ROOT, 'molecules', 'package.json'));
    const lock = json(join(ROOT, 'molecules', 'package-lock.json'));
    const installed = json(
      join(ROOT, 'molecules', 'node_modules', '@rdkit', 'rdkit', 'package.json'),
    );
    const root = readFileSync(join(ROOT, 'package.json'), 'utf8');
    const rootLock = readFileSync(join(ROOT, 'package-lock.json'), 'utf8');

    // Assert
    expect(molecules).toMatchObject({ dependencies: { '@rdkit/rdkit': '2026.9.3' } });
    expect(lock).toMatchObject({
      packages: {
        'node_modules/@rdkit/rdkit': {
          version: '2026.9.3',
          integrity: expect.stringMatching(/^sha512-/) as unknown,
        },
      },
    });
    expect(installed).toMatchObject({ version: '2026.9.3' });
    expect([root.includes('@rdkit'), rootLock.includes('@rdkit')]).toEqual([false, false]);
  });

  test('blocks install scripts in add-molecules (14)', () => {
    // Act
    const { scripts } = json(join(ROOT, 'package.json')) as { scripts: Record<string, string> };
    const npmrc = readFileSync(join(ROOT, 'molecules', '.npmrc'), 'utf8');

    // Assert
    expect(scripts['add-molecules']).toBe(
      'npm ci --prefix molecules --ignore-scripts --no-audit --no-fund',
    );
    expect(npmrc).toMatch(/^ignore-scripts=true$/m);
  });
});
