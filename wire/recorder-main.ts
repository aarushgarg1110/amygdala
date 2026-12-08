// The recorder as its own process, for the runner: prints its ports as one JSON line and stops on
// SIGTERM. node wire/recorder-main.ts <dir> <cert.pem> <key.pem> <host,host...>
import { readFileSync } from 'node:fs';
import tls from 'node:tls';
import { startRecorder } from './recorder.ts';

const HTTPS_PORT = 443;
// The real hosts' certificates chain to the system store (with any TLS-inspection root) or Node's.
const REAL_HOST_CA = [...tls.getCACertificates('bundled'), ...tls.getCACertificates('system')];

async function main(args: readonly string[]): Promise<void> {
  const [dir, certFile, keyFile, hosts] = args;
  if (dir === undefined || certFile === undefined || keyFile === undefined || hosts === undefined) {
    process.stderr.write('usage: recorder-main.ts <dir> <cert.pem> <key.pem> <host,host...>\n');
    process.exit(2);
  }
  const recorder = await startRecorder({
    dir,
    certPem: readFileSync(certFile, 'utf8'),
    keyPem: readFileSync(keyFile, 'utf8'),
    hosts: hosts.split(','),
    upstream: (host) => ({ host, port: HTTPS_PORT, ca: REAL_HOST_CA }),
  });
  process.stdout.write(
    `${JSON.stringify({ proxyPort: recorder.proxyPort, directPort: recorder.directPort })}\n`,
  );
  process.once('SIGTERM', () => {
    void recorder.close().then(() => process.exit(0));
  });
}

await main(process.argv.slice(2));
