import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { CA_FILE } from '../../src/cert-store.ts';
import { CONFIG_FILE } from '../../src/config.ts';
import { SecretReadError, type SecretSource } from '../../src/secrets/source.ts';
import { formatStatus } from '../../src/run.ts';
import { queryStatus, serve } from '../../src/serve.ts';
import {
  cleanup,
  CLEANUP,
  dataFolder,
  type Folder,
  modelRequest,
  secureThrough,
  send,
} from '../harness.ts';

afterEach(cleanup);

const SECRET_ENTRY = '\n[[detectors]]\nkind = "secret"\nname = "passwords"\nprefix = "SECRET"\n';
const VALUE = 'correct-horse-battery';

/** An in-memory Keychain: `items` by name; it records every name it is asked to read. */
function memory(items: Readonly<Record<string, string>>, denied: readonly string[] = []) {
  const read: string[] = [];
  const source: SecretSource = {
    names: (prefix) =>
      Object.keys(items)
        .filter((name) => name.startsWith(prefix))
        .sort(),
    value: (name) => {
      read.push(name);
      if (denied.includes(name))
        throw new SecretReadError(`the Keychain dialog for "${name}" was denied`);
      return String(items[name]);
    },
  };
  return { source, read };
}

async function folderWithSecrets() {
  const folder = await dataFolder();
  appendFileSync(join(folder.dir, CONFIG_FILE), SECRET_ENTRY);
  return folder;
}

async function started(folder: Folder, source: SecretSource) {
  const running = await serve(folder.dir, { ...folder.deps, secrets: source });
  CLEANUP.push(() => running.close());
  return running;
}

/** What reached the upstream for a model request carrying `text`. */
async function sent(folder: Folder, text: string) {
  const ca = readFileSync(join(folder.dir, CA_FILE), 'utf8');
  await send(
    await secureThrough(folder.port, ca),
    { method: 'POST', path: '/v1/messages' },
    Buffer.from(JSON.stringify(modelRequest(text))),
  );
  return folder.up.seen.at(-1)?.body.toString() ?? '';
}

// E6a (#133): secrets read when the proxy starts. Rows are #133's.
describe('secrets at proxy start', () => {
  test('replaces a listed secret on the way out (1)', async () => {
    // Assemble
    const folder = await folderWithSecrets();
    await started(folder, memory({ 'amygdala-secret/db': VALUE }).source);

    // Act
    const body = await sent(folder, `psql failed: password authentication for ${VALUE}`);

    // Assert
    expect(body).not.toContain(VALUE);
    expect(body).toMatch(/SECRET_[a-z2-7]{12}/);
  });

  test('never reads an item outside the prefix (5)', async () => {
    const folder = await folderWithSecrets();
    const { source, read } = memory({
      'amygdala-secret/db': VALUE,
      'wifi-at-home': 'hunter2-hunter2',
    });
    await started(folder, source);
    expect(read).toEqual(['amygdala-secret/db']);
  });

  test.each([
    [
      'a value under 8 characters',
      memory({ 'amygdala-secret/pin': '1234567' }),
      '"amygdala-secret/pin" holds fewer than 8 characters, which would garble ordinary text',
    ],
    [
      'a denied item',
      memory({ 'amygdala-secret/db': VALUE }, ['amygdala-secret/db']),
      'the Keychain dialog for "amygdala-secret/db" was denied',
    ],
    [
      'no items under the prefix',
      memory({ 'wifi-at-home': 'hunter2-hunter2' }),
      'no Keychain items under "amygdala-secret/": add one, or remove the secret detector',
    ],
  ])(
    'refuses to start for %s, naming the item only, before the key (6, 7, 8)',
    async (label, mem, message) => {
      // Assemble
      const folder = await folderWithSecrets();

      // Act and assert
      await expect(serve(folder.dir, { ...folder.deps, secrets: mem.source })).rejects.toThrow(
        message,
      );
      expect(folder.store.calls.filter((call) => call.startsWith('read'))).toEqual([]);
    },
  );

  test('shows the number of secrets in status and only counts in the audit log (11)', async () => {
    // Assemble
    const folder = await folderWithSecrets();
    await started(
      folder,
      memory({ 'amygdala-secret/a': VALUE, 'amygdala-secret/b': 'Tr0ub4dor&3-horse' }).source,
    );

    // Act
    await sent(folder, `two: ${VALUE}`);
    const status = await queryStatus(folder.dir);
    const audit = readFileSync(join(folder.dir, 'audit.jsonl'), 'utf8');

    // Assert
    expect(status?.secrets).toBe(2);
    expect(status === undefined ? '' : formatStatus(status)).toContain(
      'secrets   2 from the Keychain\n',
    );
    // modelRequest plants the text in 5 places, each a hit.
    expect(status?.hits).toMatchObject({ 'secret:passwords': 5 });
    expect(audit).toContain('"secret:passwords":5');
    for (const secret of [VALUE, 'Tr0ub4dor', 'amygdala-secret/'])
      expect(audit).not.toContain(secret);
  });
});
