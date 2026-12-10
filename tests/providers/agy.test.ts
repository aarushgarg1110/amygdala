import { describe, test } from 'vitest';

describe('agy provider (#158 PR 2)', () => {
  test.skip('matches CloudCode streamGenerateContent and generateContent POST requests only');
  test.skip('flags unscanned Google AI/telemetry hosts while letting OAuth/static hosts tunnel');
  test.skip('preserves thoughtSignature and inlineData binary payloads while counting media');
  test.skip('injects sessionNote into request.systemInstruction for agent turns only');
  test.skip('restores Gemini SSE text chunks including placeholders split across events');
  test.skip('flushes held text before functionCall, on finishReason, and on stream end');
  test.skip('leaves thought parts untouched in SSE and whole JSON replies');
  test.skip('restores functionCall.args for trusted local tools and leaves untrusted tools masked');
  test.skip('restores call_mcp_tool Arguments only when ServerName is in trustedMcpServers');
  test.skip('restores whole JSON generateContent replies with the same rules as SSE');
  test.skip('blocks compressed/binary play.googleapis.com/log telemetry fail-closed through scrubber');
});
