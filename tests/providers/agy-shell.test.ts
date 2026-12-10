import { describe, test } from 'vitest';

describe('agy shell wrapper and config (#158 PR 3)', () => {
  test.skip('emits agy() setting HTTPS_PROXY, SSL_CERT_FILE=ca-bundle.pem, and sentry=0 while unsetting bypass vars');
  test.skip('refuses agy when amygdala is not running');
  test.skip('refuses agy when ca-bundle.pem is missing and points to amygdala init');
  test.skip('refuses agy when GEMINI_API_KEY or GOOGLE_API_KEY is set');
  test.skip('refuses agy with --remote-agent, --remote-control, or remote-control subcommand');
  test.skip('refuses agy in setupLine fallback and when shell-init fails');
  test.skip('parses and validates [restore] trusted_mcp_servers into config.trust.trustedMcpServers');
});
