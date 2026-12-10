import { describe, test } from 'vitest';

describe('control watch protocol', () => {
  test.skip('should parse op watch on the control socket');
});

describe('serve + watch integration', () => {
  test.skip('should stream scrubbed outbound summary and pre-restore SSE reply for Claude without leaking real values');
  test.skip('should stream scrubbed outbound summary and pre-restore SSE and whole JSON replies for agy without leaking real values');
  test.skip('should emit blocked decisions with reason and never include blocked request bodies');
  test.skip('should broadcast independently to multiple watchers and keep serving when one disconnects');
  test.skip('should print disconnect notice and exit 0 when the proxy stops while watching');
  test.skip('should keep idle overhead at zero when no watchers are connected');
});

describe('amygdala watch CLI', () => {
  test.skip('should exit 3 when the proxy is not running');
  test.skip('should report a helpful restart refusal when connected to an older proxy without watch');
  test.skip('should report a starting refusal when the proxy has not finished unlocking');
  test.skip('should support --provider, --model-only, --all, and --no-color options');
  test.skip('should exit 2 on unknown options or unknown provider ids');
});
