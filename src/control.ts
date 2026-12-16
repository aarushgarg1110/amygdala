import net from 'node:net';
import { join } from 'node:path';
import { isRecord } from './engine/stream.ts';

/** The control socket in the data folder: `status`, denylist changes, and `watch` later (5.5). */
export const CONTROL_SOCKET = 'control.sock';
/** The largest control request accepted: a million InChIKey first blocks fit with room to spare. */
export const MAX_CONTROL_BYTES = 32 * 1024 * 1024;
const BLOCK = /^[A-Z]{14}$/;

/** What a client may ask a running serve. A request is one line; `status` stays plain text. */
export type ControlRequest =
  | { readonly op: 'status' }
  | {
      // A replace is "denylist-write" and an append its own op (#126): a proxy from before
      // appends existed refuses one instead of reading it as a replace.
      readonly op: 'denylist-write' | 'denylist-append';
      readonly name: string;
      readonly blocks: readonly string[];
      readonly rows: number;
    }
  | { readonly op: 'denylist-remove'; readonly name: string }
  // Reads the secret detector's Keychain items again (#134); a proxy from before refuses it.
  | { readonly op: 'secrets-reload' }
  // Subscribes to live scrubbed wire events over the control socket (#157), with optional RAM replay.
  | {
      readonly op: 'watch';
      readonly sinceMs?: number;
      readonly last?: number;
      readonly follow?: boolean;
    };

/** The running serve gave an answer that isn't one. */
export class ControlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ControlError';
  }
}

/** A request that can't be served; the reason never quotes it. */
export interface Refusal {
  readonly ok: false;
  readonly error: string;
}

export const refusal = (error: string): Refusal => ({ ok: false, error });

const isBlocks = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((block) => typeof block === 'string' && BLOCK.test(block));

/** The request on one line of the control socket, or why it isn't one. */
export function parseRequest(line: string): ControlRequest | Refusal {
  if (line === 'status') return { op: 'status' };
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return refusal('not a control request');
  }
  if (isRecord(value) && value.op === 'secrets-reload') return { op: 'secrets-reload' };
  if (isRecord(value) && value.op === 'watch') {
    const sinceMs = value.sinceMs;
    const last = value.last;
    const follow = value.follow;
    if (
      sinceMs !== undefined &&
      (typeof sinceMs !== 'number' || !Number.isFinite(sinceMs) || sinceMs < 0)
    ) {
      return refusal('invalid watch sinceMs');
    }
    if (
      last !== undefined &&
      (typeof last !== 'number' || !Number.isSafeInteger(last) || last <= 0)
    ) {
      return refusal('invalid watch last');
    }
    if (follow !== undefined && typeof follow !== 'boolean') {
      return refusal('invalid watch follow');
    }
    return {
      op: 'watch',
      ...(sinceMs === undefined ? {} : { sinceMs }),
      ...(last === undefined ? {} : { last }),
      ...(follow === undefined ? {} : { follow }),
    };
  }
  if (!isRecord(value) || typeof value.name !== 'string') return refusal('not a control request');
  if (value.op === 'denylist-remove') return { op: value.op, name: value.name };
  if (
    (value.op !== 'denylist-write' && value.op !== 'denylist-append') ||
    !Number.isSafeInteger(value.rows)
  ) {
    return refusal('not a control request');
  }
  if (!isBlocks(value.blocks)) return refusal('a block is not an InChIKey first block');
  return { op: value.op, name: value.name, blocks: value.blocks, rows: Number(value.rows) };
}

/** Sends `request` to the serve running for `dir` and returns its parsed answer. */
export function controlRequest(dir: string, request: ControlRequest): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const client = net.connect(join(dir, CONTROL_SOCKET));
    let text = '';
    client.on('connect', () => client.end(`${JSON.stringify(request)}\n`));
    client.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
    client.on('end', () => {
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new ControlError('the running proxy gave no answer'));
      }
    });
    client.on('error', reject);
  });
}
