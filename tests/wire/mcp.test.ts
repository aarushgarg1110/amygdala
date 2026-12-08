// D2b (#81): the wire test's MCP server. Row numbers are #81's.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { describe, expect, test } from 'vitest';
import { answer, lookupId } from '../../wire/mcp.ts';

const SEED = '0011223344556677';
// Computed here on its own, so a wrong hash in the server can't also change what is expected.
const EXPECTED = `CUST-${createHash('sha256')
  .update(SEED)
  .digest('hex')
  .split('')
  .filter((char) => char >= '0' && char <= '9')
  .join('')
  .slice(0, 9)}`;
const ask = (message: object) => {
  const reply = answer(JSON.stringify({ jsonrpc: '2.0', ...message }), SEED);
  return reply === undefined ? undefined : (JSON.parse(reply) as Record<string, unknown>);
};

describe('the MCP server (6)', () => {
  test("answers initialize with the client's protocol version and a tools capability", () => {
    expect(ask({ id: 1, method: 'initialize', params: { protocolVersion: '2099-01-01' } })).toEqual(
      {
        jsonrpc: '2.0',
        id: 1,
        result: {
          protocolVersion: '2099-01-01',
          capabilities: { tools: {} },
          serverInfo: { name: 'wire', version: '0.0.0' },
        },
      },
    );
    expect(ask({ id: 2, method: 'initialize' })).toMatchObject({
      result: { protocolVersion: '2025-06-18' },
    });
  });

  test('lists one tool, lookup', () => {
    const listed = ask({ id: 3, method: 'tools/list' }) as {
      result: { tools: { name: string }[] };
    };
    expect(listed.result.tools.map((tool) => tool.name)).toEqual(['lookup']);
  });

  test('returns the ID hashed from its seed on tools/call', () => {
    expect(lookupId(SEED)).toBe(EXPECTED);
    expect(ask({ id: 4, method: 'tools/call', params: { name: 'lookup' } })).toEqual({
      jsonrpc: '2.0',
      id: 4,
      result: { content: [{ type: 'text', text: `Customer ID: ${EXPECTED}` }] },
    });
  });

  test('answers an unknown method with an error, and ignores notifications and bad JSON', () => {
    expect(ask({ id: 5, method: 'resources/list' })).toEqual({
      jsonrpc: '2.0',
      id: 5,
      error: { code: -32_601, message: 'unknown method resources/list' },
    });
    expect(ask({ method: 'notifications/initialized' })).toBeUndefined();
    expect(answer('not json', SEED)).toBeUndefined();
    expect(answer('[1, 2]', SEED)).toBeUndefined();
  });

  test('answers over stdio as its own process', async () => {
    // Arrange
    const child = spawn(
      process.execPath,
      [new URL('../../wire/mcp-main.ts', import.meta.url).pathname, SEED],
      { stdio: ['pipe', 'pipe', 'inherit'] },
    );
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();

    // Act
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    child.stdin.write(
      '{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"lookup"}}\n',
    );
    const first = await lines.next();
    child.kill();

    // Assert: the notification got no answer, so the first line is the tool call's.
    expect(JSON.parse(String(first.value))).toMatchObject({
      id: 7,
      result: { content: [{ text: `Customer ID: ${EXPECTED}` }] },
    });
  });

  test('imports nothing but node: modules', () => {
    for (const file of ['wire/mcp.ts', 'wire/mcp-main.ts']) {
      const source = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
      const specifiers = [...source.matchAll(/\bfrom\s+'([^']+)'/g)].map((match) => match[1]);
      expect(specifiers.length).toBeGreaterThan(0);
      expect(
        specifiers.filter(
          (specifier) => !specifier?.startsWith('node:') && specifier !== './mcp.ts',
        ),
      ).toEqual([]);
    }
  });
});
