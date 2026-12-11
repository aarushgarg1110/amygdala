import { restoreMessage } from '../engine/restore.ts';
import { restoringChunks } from '../reply.ts';
import type { MediaKind, Provider } from './types.ts';

/** Domains Anthropic owns: a host belongs to Anthropic when it matches or sits under one (#152). */
export const CLAUDE_VENDOR_DOMAINS: readonly string[] = [
  'anthropic.com',
  'claude.ai',
  'claude.com',
];

/** The Claude Code hosts decrypted and scanned by default. */
export const CLAUDE_INTERCEPT_HOSTS: readonly string[] = [
  'api.anthropic.com',
  'mcp-proxy.anthropic.com',
  'claude.ai',
  'code.claude.com',
  // Claude Code's own downloads; tunnelled unscanned until 12-10 (#150).
  'downloads.claude.ai',
  'http-intake.logs.us5.datadoghq.com',
];

const API_HOST = 'api.anthropic.com';
const MODEL_PATH = /^\/v1\/messages(?:\/|$)/;
// Signed by the API: changing one is rejected with a 400, and Claude wrote them from placeholders.
const SIGNED_BLOCKS = new Set(['thinking', 'redacted_thinking']);

const isBase64Block = (record: Readonly<Record<string, unknown>>): boolean =>
  record.type === 'base64' && typeof record.data === 'string';

function claudeMediaKind(record: Readonly<Record<string, unknown>>): MediaKind | undefined {
  if (!isBase64Block(record)) return undefined;
  const mediaType = typeof record.media_type === 'string' ? record.media_type : '';
  return mediaType.startsWith('image/') ? 'image' : 'document';
}

export const claudeProvider: Provider = {
  id: 'claude',
  displayName: 'Claude Code',
  vendorName: 'Anthropic',
  defaultInterceptHosts: CLAUDE_INTERCEPT_HOSTS,
  isVendorHost: (host) => {
    const name = host.toLowerCase();
    return CLAUDE_VENDOR_DOMAINS.some((domain) => name === domain || name.endsWith(`.${domain}`));
  },
  isModelRequest: (host, method, path) =>
    host === API_HOST && method === 'POST' && MODEL_PATH.test(path),
  isSignedBlock: (record) => typeof record.type === 'string' && SIGNED_BLOCKS.has(record.type),
  isUntouchedKey: (record, key) => key === 'signature' || (isBase64Block(record) && key === 'data'),
  mediaKind: claudeMediaKind,
  createStreamRestorer: (map, trust) => restoringChunks(map, trust),
  restoreWholeReply: (body, map, trust) => restoreMessage(body, map, trust),
};
