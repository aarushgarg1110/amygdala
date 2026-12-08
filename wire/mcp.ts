// The wire test's MCP server (#81): one tool, `lookup`, whose result is an ID hashed from a seed,
// so the ID exists only in that tool result. Newline-delimited JSON-RPC over stdio; it imports only
// node: modules.
import { createHash } from 'node:crypto';

const ID_DIGITS = 9;
const FALLBACK_PROTOCOL = '2025-06-18';
const METHOD_NOT_FOUND = -32_601;

/** The ID the lookup tool returns for `seed`: the first nine digits of its SHA-256, in hex. */
export const lookupId = (seed: string) =>
  `CUST-${createHash('sha256').update(seed).digest('hex').replace(/\D/g, '').slice(0, ID_DIGITS)}`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function result(method: unknown, params: unknown, seed: string): unknown {
  if (method === 'initialize') {
    const requested = isRecord(params) ? params.protocolVersion : undefined;
    return {
      protocolVersion: typeof requested === 'string' ? requested : FALLBACK_PROTOCOL,
      capabilities: { tools: {} },
      serverInfo: { name: 'wire', version: '0.0.0' },
    };
  }
  if (method === 'tools/list') {
    return {
      tools: [
        {
          name: 'lookup',
          description: 'Returns the customer ID for this automated test.',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    };
  }
  if (method === 'tools/call') {
    return { content: [{ type: 'text', text: `Customer ID: ${lookupId(seed)}` }] };
  }
  return undefined;
}

/** The reply line to one request line, or undefined for a notification or a line that isn't JSON. */
export function answer(line: string, seed: string): string | undefined {
  let request: unknown;
  try {
    request = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(request) || request.id === undefined) return undefined;
  const value = result(request.method, request.params, seed);
  const reply =
    value === undefined
      ? { error: { code: METHOD_NOT_FOUND, message: `unknown method ${String(request.method)}` } }
      : { result: value };
  return JSON.stringify({ jsonrpc: '2.0', id: request.id, ...reply });
}
