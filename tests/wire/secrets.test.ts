import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { CONFIG_FILE } from '../../src/config.ts';
import type { Run } from '../../src/process.ts';
import { secretEntry, secretFolder, secretPlan, withSecretConfig } from '../../wire/secrets.ts';

const MADE: string[] = [];
afterEach(() => {
  for (const dir of MADE.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const temporary = () => {
  const dir = mkdtempSync(join(tmpdir(), 'amyg-wire-secrets-'));
  MADE.push(dir);
  return dir;
};

/** A fake `security` that records each call, failing the add when told to. */
function security(failAdd = false) {
  const calls: (readonly string[])[] = [];
  const run: Run = (command, args) => {
    calls.push(args);
    return {
      status: failAdd && args[0] === 'add-generic-password' ? 45 : 0,
      stdout: '',
      stderr: '',
    };
  };
  return { run, calls };
}

// E6b (#134): the wire test's secret canary. Rows are #134's.
describe('wire test secret canary', () => {
  test('plans a random 24-character canary under a test prefix, typed, read, by Bash and in a basic-auth header (6)', () => {
    // Act
    const plan = secretPlan();
    const folder = secretFolder(temporary(), plan);
    const files = Object.fromEntries(
      readdirSync(folder.work).map((name) => [name, readFileSync(join(folder.work, name), 'utf8')]),
    );

    // Assert
    expect(plan.value).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(plan.prefix).toMatch(/^amygdala-secret-wiretest\/[0-9a-f]{8}\/$/);
    expect(plan.items).toEqual({ [`${plan.prefix}canary`]: plan.value });
    expect(plan.planted.map((planted) => planted.route)).toEqual([
      'history',
      'typed',
      'read',
      'bash',
      'header',
    ]);
    expect(folder.firsts[0]).toContain(plan.value);
    expect(folder.prompt).toContain(`2. This password: ${plan.value}`);
    expect(files['creds.txt']).toContain(plan.value);
    expect(files['compute.sh']).toContain(plan.value);
    expect(files['request.txt']).toBe(
      `Authorization: Basic ${Buffer.from(`svc:${plan.value}`).toString('base64')}\n`,
    );
    expect(files['request.txt']).not.toContain(plan.value);
    expect(secretPlan().value).not.toBe(plan.value);
  });

  test('removes the canary item and restores the config afterwards, also when the run throws (6)', async () => {
    // Assemble
    const dir = temporary();
    writeFileSync(join(dir, CONFIG_FILE), '# the dev config\n');
    const before = readFileSync(join(dir, CONFIG_FILE));
    const plan = secretPlan();
    const name = `${plan.prefix}canary`;
    const { run, calls } = security();

    // Act
    const during = await withSecretConfig(
      dir,
      plan,
      () => Promise.resolve(readFileSync(join(dir, CONFIG_FILE), 'utf8')),
      run,
    );
    const thrown = withSecretConfig(
      dir,
      plan,
      () => Promise.reject(new Error('the run failed')),
      run,
    );

    // Assert
    expect(during).toBe(`# the dev config\n${secretEntry(plan.prefix)}`);
    await expect(thrown).rejects.toThrow('the run failed');
    expect(readFileSync(join(dir, CONFIG_FILE))).toEqual(before);
    expect(calls.filter((args) => args[0] === 'delete-generic-password')).toHaveLength(2);
    expect(
      calls
        .filter((args) => args[0] === 'delete-generic-password')
        .every((args) => args.includes(name)),
    ).toBe(true);
  });

  test('refuses to run when the canary item cannot be added, and still cleans up', async () => {
    const dir = temporary();
    writeFileSync(join(dir, CONFIG_FILE), '# the dev config\n');
    const { run, calls } = security(true);
    await expect(
      withSecretConfig(dir, secretPlan(), () => Promise.resolve(1), run),
    ).rejects.toThrow('security exit 45');
    expect(readFileSync(join(dir, CONFIG_FILE), 'utf8')).toBe('# the dev config\n');
    expect(calls.some((args) => args[0] === 'delete-generic-password')).toBe(true);
  });

  test('leaves the canary out with --leave-out secret, so the run reports LEAK (6)', () => {
    // A decoy holds the prefix, so the detector starts, but the planted value isn't in the Keychain.
    const plan = secretPlan(true);
    expect(Object.keys(plan.items)).toEqual([`${plan.prefix}decoy`]);
    expect(Object.values(plan.items)).not.toContain(plan.value);
    expect(plan.planted.every((planted) => planted.value === plan.value)).toBe(true);
  });
});
