// The bench's proxy (#94): serve in its own process, so its memory is measured on its own, on a
// temporary data folder with in-memory keys. Prints its port and folder as one JSON line; on
// stdin, `mem` prints its memory and `stop` ends it. node wire/bench-server.ts <port> <ca.pem>
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { OpensslMinter } from '../src/certs.ts';
import { CONFIG_FILE } from '../src/config.ts';
import { init } from '../src/init.ts';
import { forwarder } from '../src/intercept.ts';
import { loadKey } from '../src/key.ts';
import type { SecretStore } from '../src/keychain.ts';
import { DENYLIST_DIR, denylistDigest } from '../src/molecules/denylist.ts';
import { serve } from '../src/serve.ts';

// BENCH_SMILES=all or denylist adds a smiles detector, to measure what RDKit costs (#98); the
// denylist then holds one public compound, aspirin.
const SMILES = process.env.BENCH_SMILES;
const ASPIRIN_KEY = 'BSYNRYMUTXBXSQ';

/** Keys held in memory: the bench never touches the Keychain. */
class Store implements SecretStore {
  readonly #secrets = new Map<string, string>();
  has(account: string) {
    return this.#secrets.has(account);
  }
  read(account: string) {
    return this.#secrets.get(account);
  }
  add(account: string, secret: string) {
    if (this.#secrets.has(account)) throw new Error(`a key for ${account} is already held`);
    this.#secrets.set(account, secret);
  }
  remove(account: string) {
    this.#secrets.delete(account);
  }
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => {
        resolve(port);
      });
    });
  });

async function main(args: readonly string[]) {
  const [upstreamPort, caFile] = args;
  if (upstreamPort === undefined || caFile === undefined) {
    process.stderr.write('usage: bench-server.ts <upstream port> <upstream ca.pem>\n');
    process.exit(2);
  }
  const dir = mkdtempSync(join(tmpdir(), 'amygdala-bench-'));
  const store = new Store();
  const tlsKeys = new Store();
  init(dir, { store, tlsKeys, minter: new OpensslMinter() });
  writeFileSync(
    join(dir, CONFIG_FILE),
    `[[detectors]]\nkind = "pattern"\nname = "customer-id"\nprefix = "CUST"\npattern = 'CUST-\\d{4,}'\n\n[proxy]\nport = ${String(await freePort())}\n`,
  );
  if (SMILES !== undefined) {
    appendFileSync(
      join(dir, CONFIG_FILE),
      `\n[[detectors]]\nkind = "smiles"\nname = "structure"\nprefix = "MOL"\nmode = "${SMILES}"\n`,
    );
    mkdirSync(join(dir, DENYLIST_DIR));
    writeFileSync(
      join(dir, DENYLIST_DIR, 'bench.hmac'),
      `${denylistDigest(loadKey(dir, store), ASPIRIN_KEY)}\n`,
    );
  }
  const running = await serve(dir, {
    store,
    tlsKeys,
    version: 'bench',
    log: () => undefined,
    logRequests: false,
    forward: forwarder({
      upstreamCa: [readFileSync(caFile, 'utf8')],
      resolve: () => ({ host: '127.0.0.1', port: Number(upstreamPort) }),
    }),
  });
  process.stdout.write(`${JSON.stringify({ port: running.port, dir })}\n`);
  createInterface({ input: process.stdin }).on('line', (line) => {
    if (line === 'mem') process.stdout.write(`${JSON.stringify(process.memoryUsage())}\n`);
    if (line === 'stop') {
      void running.close().then(() => {
        rmSync(dir, { recursive: true, force: true });
        process.exit(0);
      });
    }
  });
}

await main(process.argv.slice(2));
