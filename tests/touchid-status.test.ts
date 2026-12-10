import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { formatStatus } from '../src/run.ts';
import { fallbackLine, queryStatus, serve, type Status } from '../src/serve.ts';
import { NOT_BUILT } from '../src/touchid.ts';
import { TOUCHID_FILE, TouchIdStore } from '../src/touchid-store.ts';
import { CLEANUP, cleanup, dataFolder } from './harness.ts';
import { fakeTouchId } from './touchid-fake.ts';

afterEach(cleanup);

const BASE: Status = {
  running: true,
  version: 'test',
  pid: 1,
  port: 2,
  startedAt: 'then',
  detectors: ['pattern:customer-id'],
  requests: { tokenized: 0, forwarded: 0, blocked: 0 },
  hits: {},
};
const lines = (status: Status) => formatStatus(status).split('\n');

describe('status and the start log with Touch ID', () => {
  test('shows Touch ID when the key unlocked that way (T1)', () => {
    // Act
    const shown = lines({ ...BASE, unlock: { via: 'touch-id' } });

    // Assert: right under the running line
    expect(shown[1]).toBe('key       Touch ID');
  });

  test('shows the Keychain fallback with why, and logs the advice at start (T2)', async () => {
    // Arrange: a folder with a key.touchid the helper calls unusable
    const folder = await dataFolder();
    writeFileSync(join(folder.dir, TOUCHID_FILE), 'wrapped');
    const fake = fakeTouchId({ unwrap: { kind: 'unusable', why: 'helper crashed' } });
    const store = new TouchIdStore(folder.store, fake.ops);

    // Act
    const running = await serve(folder.dir, { ...folder.deps, store });
    CLEANUP.push(() => running.close());
    const status = await queryStatus(folder.dir);

    // Assert
    expect(status?.unlock).toEqual({ via: 'keychain', fallback: 'helper crashed' });
    expect(folder.lines).toContain(fallbackLine('helper crashed'));
    expect(lines({ ...BASE, unlock: { via: 'keychain', fallback: 'helper crashed' } })[1]).toBe(
      'key       Keychain password (Touch ID unusable: helper crashed)',
    );
    expect(fallbackLine('helper crashed')).toBe(
      "the Touch ID key can't be used here (helper crashed): unlocked with the Keychain password; run `amygdala key touch-id` to make a new one",
    );
    expect(fallbackLine(NOT_BUILT)).toBe(
      "the Touch ID key can't be used here (not built: npm run add-touchid): unlocked with the Keychain password; run `npm run add-touchid`",
    );
  });

  test('shows the Keychain password when there is no Touch ID file (T3)', async () => {
    // Arrange: the Touch ID store over a folder that has no key.touchid
    const folder = await dataFolder();
    const fake = fakeTouchId({});
    const store = new TouchIdStore(folder.store, fake.ops);

    // Act
    const running = await serve(folder.dir, { ...folder.deps, store });
    CLEANUP.push(() => running.close());
    const status = await queryStatus(folder.dir);

    // Assert: no advice logged, and the helper never ran
    expect(status?.unlock).toEqual({ via: 'keychain' });
    expect(lines({ ...BASE, unlock: { via: 'keychain' } })[1]).toBe('key       Keychain password');
    expect(folder.lines.some((line) => line.includes('Touch ID'))).toBe(false);
    expect(fake.calls).toEqual([]);
  });

  test("shows no key line for an older proxy's status (T4)", async () => {
    // Arrange: a plain store, which can't tell how it unlocked
    const folder = await dataFolder();

    // Act
    const running = await serve(folder.dir, folder.deps);
    CLEANUP.push(() => running.close());
    const status = await queryStatus(folder.dir);

    // Assert
    expect(status).not.toHaveProperty('unlock');
    expect(lines(BASE).some((line) => line.startsWith('key'))).toBe(false);
  });
});
