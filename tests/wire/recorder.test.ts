// D1b (#71): the wire test's recorder, on local TLS: a local client in front, a local upstream
// behind. Row numbers are #71's.
import { describe, test } from 'vitest';

const ROUTES = ['over CONNECT', 'over direct TLS'];

describe('recording (R1)', () => {
  test.skip.each(ROUTES)(
    'saves the method, host, URL, headers and body exactly %s',
    () => undefined,
  );
  test.skip.each(ROUTES)(
    'forwards the request to the upstream and streams the reply back %s',
    () => undefined,
  );
  test.skip('numbers requests from 1 in the order they arrive', () => undefined);
  test.skip('answers 502, and still saves the request, when the upstream is down', () => undefined);
});

describe('tunneling (R2)', () => {
  test.skip("tunnels a host it doesn't intercept with its bytes unchanged, saving only its name", () =>
    undefined);
});

describe('independence', () => {
  test.skip('imports nothing but node: modules', () => undefined);
});
