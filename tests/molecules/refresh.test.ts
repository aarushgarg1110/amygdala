import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { CA_FILE } from '../../src/cert-store.ts';
import { CONFIG_FILE } from '../../src/config.ts';
import { controlRequest, MAX_CONTROL_BYTES, parseRequest } from '../../src/control.ts';
import { loadKey } from '../../src/key.ts';
import { DENYLIST_DIR, denylistDigest, writeList } from '../../src/molecules/denylist.ts';
import { loadRDKit } from '../../src/molecules/rdkit.ts';
import { main, type MainDeps } from '../../src/run.ts';
import { queryStatus, serve } from '../../src/serve.ts';
import {
  CLEANUP,
  cleanup,
  dataFolder,
  type Folder,
  mainDeps,
  modelRequest,
  reads,
  secureThrough,
  send,
} from '../harness.ts';
import { counting } from './counting.ts';
import { ASPIRIN, CAFFEINE } from './public.ts';

afterEach(cleanup);

const ASPIRIN_KEY = 'BSYNRYMUTXBXSQ';
const CAFFEINE_KEY = 'RYYVLZVUVIJVGH';
const SMILES_ENTRY = '\n[[detectors]]\nkind = "smiles"\nname = "structure"\nprefix = "MOL"\n';

/** A data folder in denylist mode whose lists hold `lists` (name -> InChIKey first blocks). */
async function folderWith(lists: Readonly<Record<string, readonly string[]>>, smiles = true) {
  const folder = await dataFolder();
  if (smiles) appendFileSync(join(folder.dir, CONFIG_FILE), SMILES_ENTRY);
  const key = loadKey(folder.dir, folder.store);
  for (const [name, blocks] of Object.entries(lists)) {
    writeList(
      folder.dir,
      'structure',
      name,
      { key, blocks: new Set(blocks), rows: blocks.length },
      new Date(),
      'replace',
    );
  }
  folder.store.calls.length = 0;
  return { folder, key };
}

async function started(folder: Folder) {
  const running = await serve(folder.dir, folder.deps);
  CLEANUP.push(() => running.close());
  return running;
}

const denylist =
  (folder: Folder, extra: Partial<MainDeps> = {}) =>
  (...args: string[]) =>
    main(['denylist', ...args], { ...mainDeps(folder), ...extra });

/** What reached the upstream for a model request mentioning `structure`. */
async function sent(folder: Folder, structure: string) {
  const ca = readFileSync(join(folder.dir, CA_FILE), 'utf8');
  const secure = await secureThrough(folder.port, ca);
  await send(
    secure,
    { method: 'POST', path: '/v1/messages' },
    Buffer.from(JSON.stringify(modelRequest(structure))),
  );
  return folder.up.seen.at(-1)?.body.toString() ?? '';
}

/** One raw line to the control socket, and the answer. */
const raw = (folder: Folder, line: string) =>
  new Promise<string>((resolve, reject) => {
    const client = net.connect(folder.socket);
    let text = '';
    client.on('connect', () => client.end(line));
    client.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
    client.on('end', () => {
      resolve(text);
    });
    client.on('error', reject);
  });

const input = (folder: Folder, name: string, content: string) => {
  const file = join(folder.dir, name);
  writeFileSync(file, content);
  return file;
};

// E2b (#106): the running proxy hashes and reloads the denylist. Rows are #106's.
describe('denylist changes through the running proxy', () => {
  test('adds a list with no key read, replacing the new compound on the next request (1)', async () => {
    // Assemble
    const { folder } = await folderWith({ base: [ASPIRIN_KEY] });
    await started(folder);
    const before = reads(folder.store);

    // Act
    const outcome = await denylist(folder)('add', input(folder, 'new.smi', CAFFEINE));

    // Assert
    expect(outcome.stdout).toContain(
      'new: 1 key from 1 row (+1 new)\nthe running proxy uses it now: 2 keys listed',
    );
    expect(reads(folder.store)).toBe(before);
    expect(await sent(folder, CAFFEINE)).not.toContain(CAFFEINE);
    expect((await queryStatus(folder.dir))?.structures).toEqual({ mode: 'denylist', denylist: 2 });
  });

  test('adds a list by reading the key once when the proxy is stopped (2)', async () => {
    // Assemble
    const { folder } = await folderWith({ base: [ASPIRIN_KEY] });

    // Act
    const outcome = await denylist(folder)('add', input(folder, 'new.smi', CAFFEINE));

    // Assert
    expect(outcome.stdout).toContain('the proxy reads it when it starts');
    expect(reads(folder.store)).toBe(1);
  });

  test("removes a list at once, keeping the other lists' compounds (3)", async () => {
    // Assemble
    const { folder } = await folderWith({ base: [ASPIRIN_KEY], extra: [CAFFEINE_KEY] });
    await started(folder);

    // Act
    const removed = await denylist(folder)('remove', 'extra');
    const last = await denylist(folder)('remove', 'base');

    // Assert
    expect(removed.stdout).toBe(
      'removed extra (1 key)\nthe running proxy uses it now: 1 key listed\n',
    );
    expect(last.stdout).toBe(
      'removed base (1 key)\nthe running proxy now lists nothing: no structure is protected until you add a list\n',
    );
    expect(await sent(folder, CAFFEINE)).toContain(CAFFEINE);
  });

  test('keeps the old list when the write fails, and says why (4)', async () => {
    // Assemble: a folder where the temporary file must go, so the write fails.
    const { folder } = await folderWith({ base: [ASPIRIN_KEY] });
    await started(folder);
    mkdirSync(join(folder.dir, DENYLIST_DIR, 'structure', 'new.hmac.tmp'));

    // Act
    const outcome = await denylist(folder)('add', input(folder, 'new.smi', CAFFEINE));

    // Assert
    expect([outcome.exitCode, outcome.stderr]).toEqual([
      1,
      expect.stringContaining('the running proxy refused: '),
    ]);
    expect(await sent(folder, ASPIRIN)).not.toContain(ASPIRIN);
    expect(await sent(folder, CAFFEINE)).toContain(CAFFEINE);
  });

  test('refuses a reload that finds a list made with another key, keeping the lists in use (4)', async () => {
    // Assemble: a list made with another key appears while the proxy runs.
    const { folder } = await folderWith({ base: [ASPIRIN_KEY] });
    await started(folder);
    const other = Uint8Array.from(Array(32).keys(), (i) => 255 - i);
    writeList(
      folder.dir,
      'structure',
      'stale',
      { key: other, blocks: new Set([CAFFEINE_KEY]), rows: 1 },
      new Date(),
      'replace',
    );

    // Act
    const outcome = await denylist(folder)('add', input(folder, 'new.smi', CAFFEINE));

    // Assert
    expect(outcome.stderr).toContain('stale.hmac was made with another key: import it again');
    expect(await sent(folder, ASPIRIN)).not.toContain(ASPIRIN);
    expect((await queryStatus(folder.dir))?.structures?.denylist).toBe(1);
  });

  test('answers with counts only, never a block or a digest, and audits counts only (5)', async () => {
    // Assemble
    const { folder, key } = await folderWith({ base: [ASPIRIN_KEY] });
    await started(folder);

    // Act
    const reply = await controlRequest(folder.dir, {
      op: 'denylist-write',
      name: 'x',
      blocks: [CAFFEINE_KEY],
      rows: 1,
    });
    const audit = readFileSync(join(folder.dir, 'audit.jsonl'), 'utf8');

    // Assert
    expect(reply).toEqual({ ok: true, keys: 1, added: 1, gone: 0, listed: 2 });
    for (const secret of [CAFFEINE_KEY, denylistDigest(key, CAFFEINE_KEY)]) {
      expect(JSON.stringify(reply)).not.toContain(secret);
      expect(audit).not.toContain(secret);
    }
    expect(audit).toMatch(
      /"event":"denylist","op":"denylist-write","name":"x","keys":1,"added":1,"gone":0,"listed":2/,
    );
  });

  test('refreshes from a pipe twice with no dialog, the second changing nothing (6)', async () => {
    // Assemble
    const { folder } = await folderWith({ base: [ASPIRIN_KEY] });
    await started(folder);
    const before = reads(folder.store);
    const nightly = denylist(folder, { readStdin: () => Promise.resolve(`${CAFFEINE}\n`) });

    // Act
    const first = await nightly('add', '-', '--name', 'acas', '--format', 'smi');
    const second = await nightly('add', '-', '--name', 'acas', '--format', 'smi');

    // Assert
    expect(first.stdout).toContain('acas: 1 key from 1 row (+1 new)');
    expect(second.stdout).toContain('acas: 1 key from 1 row (+0 new)');
    expect(reads(folder.store)).toBe(before);
  });

  test.each([
    ['text that is not JSON', 'hello\n', 'not a control request'],
    ['an unknown op', '{"op":"bogus","name":"x"}\n', 'not a control request'],
    [
      'a write without rows',
      '{"op":"denylist-write","name":"x","blocks":[]}\n',
      'not a control request',
    ],
    ['a request without a name', '{"op":"denylist-remove"}\n', 'not a control request'],
    [
      'a block that is not one',
      '{"op":"denylist-write","name":"x","blocks":["cc(=o)"],"rows":1}\n',
      'a block is not an InChIKey first block',
    ],
  ])('refuses %s (5)', async (label, line, error) => {
    const { folder } = await folderWith({ base: [ASPIRIN_KEY] });
    await started(folder);
    expect(JSON.parse(await raw(folder, line))).toEqual({ ok: false, error });
  });

  test('refuses a request over MAX_CONTROL_BYTES (5)', { timeout: 30_000 }, async () => {
    const { folder } = await folderWith({ base: [ASPIRIN_KEY] });
    await started(folder);
    expect(JSON.parse(await raw(folder, 'x'.repeat(MAX_CONTROL_BYTES + 1)))).toEqual({
      ok: false,
      error: `a request over ${String(MAX_CONTROL_BYTES)} bytes`,
    });
  });

  test('says to restart a running proxy that has no smiles detector (1)', async () => {
    // Assemble: started without one, then a smiles entry added to the config.
    const { folder } = await folderWith({}, false);
    await started(folder);
    appendFileSync(join(folder.dir, CONFIG_FILE), SMILES_ENTRY);

    // Act
    const outcome = await denylist(folder)('add', input(folder, 'a.smi', ASPIRIN));

    // Assert
    expect(outcome.stderr).toBe(
      'amygdala denylist: the running proxy refused: the running proxy has no smiles detector: amygdala stop && amygdala start\n',
    );
  });

  test('still answers a status request (5)', async () => {
    const { folder } = await folderWith({ base: [ASPIRIN_KEY] });
    await started(folder);
    expect(JSON.parse(await raw(folder, 'status\n'))).toMatchObject({
      running: true,
      structures: { mode: 'denylist', denylist: 1 },
    });
  });

  test('refuses a remove of an unknown list through the proxy, naming it (3)', async () => {
    const { folder } = await folderWith({ base: [ASPIRIN_KEY] });
    await started(folder);
    const outcome = await denylist(folder)('remove', 'nope');
    expect(outcome.stderr).toBe(
      'amygdala denylist: the running proxy refused: no list named "nope"\n',
    );
  });

  test('refuses an answer that is not JSON', async () => {
    // Assemble: something that answers status like a serve, then garbage.
    const { folder } = await folderWith({ base: [ASPIRIN_KEY] });
    const fake = net.createServer((client) => {
      client.once('data', (chunk: Buffer) =>
        client.end(
          chunk.toString().startsWith('status') ? '{"running":true,"pid":1,"port":1}' : 'garbage',
        ),
      );
    });
    await new Promise<void>((resolve) => fake.listen(folder.socket, resolve));
    CLEANUP.push(() => new Promise((resolve) => fake.close(resolve)));

    // Act
    const outcome = await denylist(folder)('remove', 'base');

    // Assert
    expect(outcome.stderr).toBe('amygdala denylist: the running proxy gave no answer\n');
  });

  test('reports an answer that is no change as a refusal', async () => {
    // Assemble: something that answers status like a serve, and anything else with nothing usable.
    const { folder } = await folderWith({ base: [ASPIRIN_KEY] });
    const fake = net.createServer((client) => {
      client.once('data', (chunk: Buffer) =>
        client.end(
          chunk.toString().startsWith('status') ? '{"running":true,"pid":1,"port":1}' : '{}',
        ),
      );
    });
    await new Promise<void>((resolve) => fake.listen(folder.socket, resolve));
    CLEANUP.push(() => new Promise((resolve) => fake.close(resolve)));

    // Act
    const outcome = await denylist(folder)('remove', 'base');

    // Assert
    expect(outcome.stderr).toBe('amygdala denylist: the running proxy refused: undefined\n');
  });
});

// #127: a denylist change reaches text the proxy scanned before it.
describe('denylist changes and text scanned before them', () => {
  test('replaces a structure listed after its text was first scanned (1)', async () => {
    // Assemble: caffeine is not listed yet, so its text goes out as written.
    const { folder } = await folderWith({ reg: [ASPIRIN_KEY] });
    await started(folder);
    const before = await sent(folder, CAFFEINE);

    // Act: tonight's list adds caffeine; the same text comes again, as a resent history does.
    await denylist(folder)('add', input(folder, 'tonight.smi', CAFFEINE), '--name', 'tonight');
    const after = await sent(folder, CAFFEINE);

    // Assert
    expect(before).toContain(CAFFEINE);
    expect(after).not.toContain(CAFFEINE);
  });

  test('lets through a structure whose list was replaced without it (2)', async () => {
    // Assemble
    const { folder } = await folderWith({ reg: [ASPIRIN_KEY] });
    await started(folder);
    const before = await sent(folder, ASPIRIN);

    // Act: the list is replaced by one without aspirin.
    await denylist(folder)('add', input(folder, 'reg.smi', CAFFEINE), '--name', 'reg', '--replace');
    const after = await sent(folder, ASPIRIN);

    // Assert
    expect(before).not.toContain(ASPIRIN);
    expect(after).toContain(ASPIRIN);
  });

  test('forgets cached scans when a list is removed (3)', async () => {
    // Assemble: aspirin is held by a list of its own, caffeine by another.
    const { folder } = await folderWith({ reg: [CAFFEINE_KEY], old: [ASPIRIN_KEY] });
    await started(folder);
    const before = await sent(folder, ASPIRIN);

    // Act
    await denylist(folder)('remove', 'old');
    const after = await sent(folder, ASPIRIN);

    // Assert
    expect(before).not.toContain(ASPIRIN);
    expect(after).toContain(ASPIRIN);
  });

  test('serves the same request from the cache when no list changed (4)', async () => {
    // Assemble: a proxy whose RDKit counts its parses.
    const { folder } = await folderWith({ reg: [ASPIRIN_KEY] });
    const { rdkit, counts } = counting(await loadRDKit());
    const running = await serve(folder.dir, {
      ...folder.deps,
      loadRDKit: () => Promise.resolve(rdkit),
    });
    CLEANUP.push(() => running.close());

    // Act
    const first = await sent(folder, ASPIRIN);
    const parses = counts.getMol;
    const second = await sent(folder, ASPIRIN);

    // Assert: both protected, and the second needed no parse at all.
    expect([first.includes(ASPIRIN), second.includes(ASPIRIN)]).toEqual([false, false]);
    expect(parses).toBeGreaterThan(0);
    expect(counts.getMol).toBe(parses);
  });
});

// E7 (#126): appending through the running proxy.
describe('denylist append through the running proxy', () => {
  test('appends and replaces over the control socket, in use on the next request (7)', async () => {
    // Assemble
    const { folder } = await folderWith({ reg: [ASPIRIN_KEY] });
    await started(folder);
    const before = reads(folder.store);
    const run = denylist(folder);

    // Act: add caffeine to the list, then replace the list with caffeine alone.
    const appended = await run('add', input(folder, 'tonight.smi', CAFFEINE), '--name', 'reg');
    const both = [await sent(folder, ASPIRIN), await sent(folder, CAFFEINE)];
    const replaced = await run(
      'add',
      input(folder, 'full.smi', CAFFEINE),
      '--name',
      'reg',
      '--replace',
    );
    const after = [await sent(folder, ASPIRIN), await sent(folder, CAFFEINE)];

    // Assert: no key read, and each change in use on the very next request.
    expect(appended.stdout).toContain(
      'reg: 2 keys from 1 row (+1 new)\nthe running proxy uses it now: 2 keys listed',
    );
    expect(both.map((body, i) => body.includes([ASPIRIN, CAFFEINE][i] ?? ''))).toEqual([
      false,
      false,
    ]);
    expect(replaced.stdout).toContain('reg: 1 key from 1 row (+0 new, -1 gone)');
    expect(after.map((body, i) => body.includes([ASPIRIN, CAFFEINE][i] ?? ''))).toEqual([
      true,
      false,
    ]);
    expect(reads(folder.store)).toBe(before);
  });

  test('has an older proxy refuse an append rather than read it as a replace (8)', () => {
    // Assemble: an append as the CLI sends it, and the op names a proxy from before #126 knew.
    const append = JSON.stringify({
      op: 'denylist-append',
      name: 'reg',
      blocks: [ASPIRIN_KEY],
      rows: 1,
    });
    const known = new Set(['status', 'denylist-write', 'denylist-remove']);

    // Act
    const parsed = parseRequest(append);

    // Assert: append is its own op, which an older proxy's parser refuses as unknown (its
    // "unknown op" test above), and never the replace op.
    expect(parsed).toEqual({ op: 'denylist-append', name: 'reg', blocks: [ASPIRIN_KEY], rows: 1 });
    expect(known.has('op' in parsed ? parsed.op : '')).toBe(false);
    expect(parseRequest(append.replace('denylist-append', 'denylist-merge'))).toEqual({
      ok: false,
      error: 'not a control request',
    });
  });
});
