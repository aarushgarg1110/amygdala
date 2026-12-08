// The MCP server as its own process, for Claude Code's --mcp-config: node wire/mcp-main.ts <seed>
import { createInterface } from 'node:readline';
import { answer } from './mcp.ts';

const SEED = process.argv[2] ?? '';
createInterface({ input: process.stdin }).on('line', (line) => {
  const reply = answer(line, SEED);
  if (reply !== undefined) process.stdout.write(`${reply}\n`);
});
