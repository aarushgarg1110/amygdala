import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { CA_FILE } from '../../src/cert-store.ts';
import { CONFIG_FILE } from '../../src/config.ts';
import { parseRequest } from '../../src/control.ts';
import { main } from '../../src/run.ts';
import { SecretReadError, type SecretSource } from '../../src/secrets/source.ts';
import { queryStatus, serve } from '../../src/serve.ts';
import {
  cleanup,
  CLEANUP,
  dataFolder,
  type Folder,
  mainDeps,
  modelRequest,
  reads,
  secureThrough,
  send,
} from '../harness.ts';

afterEach(cleanup);

const SECRET_ENTRY = '\n[[detectors]]\nkind = "secret"\nname = "passwords"\nprefix = "SECRET"\n';
const OLD = 'correct-horse-battery';
const NEW = 'Tr0ub4dor&3-horse';

/** A Keychain the test can change while the proxy runs. */
function changeable(start: Readonly<Record<string, string>>) {
  const items: Record<string, string> = { ...start };
  const denied = new Set<string>();
  const source: SecretSource = {
    names: (prefix) =>
      Object.keys(items)
        .filter((name) => name.startsWith(prefix))
        .sort(),
    value: (name) => {
      if (denied.has(name))
        throw new SecretReadError(`the Keychain dialog for "${name}" was denied`);
      return String(items[name]);
    },
  };
  return { items, denied, source };
}

async function running(start: Readonly<Record<string, string>>) {
  const folder = await dataFolder();
  appendFileSync(join(folder.dir, CONFIG_FILE), SECRET_ENTRY);
  const keychain = changeable(start);
  const proxy = await serve(folder.dir, { ...folder.deps, secrets: keychain.source });
  CLEANUP.push(() => proxy.close());
  return { folder, keychain, reload: () => main(['secrets', 'reload'], mainDeps(folder)) };
}

async function sent(folder: Folder, text: string) {
  const ca = readFileSync(join(folder.dir, CA_FILE), 'utf8');
  await send(
    await secureThrough(folder.port, ca),
    { method: 'POST', path: '/v1/messages' },
    Buffer.from(JSON.stringify(modelRequest(text))),
  );
  return folder.up.seen.at(-1)?.body.toString() ?? '';
}

// E6b (#134): secrets reloaded while the proxy runs. Rows are #134's.
describe('secrets reload', () => {
  test('lists and reads the items again: a new one protected, a removed one let through (1)', async () => {
    // Assemble
    const { folder, keychain, reload } = await running({ 'amygdala-secret/old': OLD });
    const before = reads(folder.store);

    // Act: the old item goes, a new one comes.
    delete keychain.items['amygdala-secret/old'];
    keychain.items['amygdala-secret/new'] = NEW;
    const outcome = await reload();

    // Assert: no key read, counts only, both changes in use on the next requests.
    expect([outcome.exitCode, outcome.stdout]).toEqual([0, 'secrets: 1 in use\n']);
    expect(await sent(folder, NEW)).not.toContain(NEW);
    expect(await sent(folder, OLD)).toContain(OLD);
    expect((await queryStatus(folder.dir))?.secrets).toBe(1);
    expect(reads(folder.store)).toBe(before);
  });

  test('replaces a value sent before its item existed once reloaded (2)', async () => {
    // Assemble: NEW goes out as written while it isn't listed.
    const { folder, keychain, reload } = await running({ 'amygdala-secret/old': OLD });
    const first = await sent(folder, NEW);

    // Act
    keychain.items['amygdala-secret/new'] = NEW;
    await reload();
    const again = await sent(folder, NEW);

    // Assert: the scan cache was dropped (#127), so the same text is scanned again.
    expect(first).toContain(NEW);
    expect(again).not.toContain(NEW);
  });

  test.each([
    [
      'a short value',
      (k: ReturnType<typeof changeable>) => (k.items['amygdala-secret/pin'] = '1234567'),
      '"amygdala-secret/pin" holds fewer than 8 characters',
    ],
    [
      'a denied item',
      (k: ReturnType<typeof changeable>) => k.denied.add('amygdala-secret/old'),
      'the Keychain dialog for "amygdala-secret/old" was denied',
    ],
  ])(
    'refuses a reload that finds %s, keeping the secrets in use (3)',
    async (label, change, message) => {
      // Assemble
      const { folder, keychain, reload } = await running({ 'amygdala-secret/old': OLD });

      // Act
      change(keychain);
      const outcome = await reload();

      // Assert
      expect(outcome.exitCode).toBe(1);
      expect(outcome.stderr).toContain(message);
      expect(outcome.stderr).not.toContain(OLD);
      expect(await sent(folder, OLD)).not.toContain(OLD);
    },
  );

  test('says amygdala is not running when no proxy answers (4)', async () => {
    const folder = await dataFolder();
    const outcome = await main(['secrets', 'reload'], mainDeps(folder));
    expect([outcome.exitCode, outcome.stderr]).toEqual([
      1,
      "amygdala secrets: amygdala isn't running: amygdala start\n",
    ]);
  });

  test('has an older proxy refuse the reload as an unknown operation (5)', () => {
    // The reload is a request of its own; a proxy that doesn't know it answers "not a control request".
    expect(parseRequest('{"op":"secrets-reload"}')).toEqual({ op: 'secrets-reload' });
    expect(parseRequest('{"op":"secrets-reload-all"}')).toEqual({
      ok: false,
      error: 'not a control request',
    });
  });

  test('explains its usage', async () => {
    const folder = await dataFolder();
    expect((await main(['secrets'], mainDeps(folder))).exitCode).toBe(2);
    expect((await main(['secrets', 'reload', 'now'], mainDeps(folder))).exitCode).toBe(2);
  });
});
