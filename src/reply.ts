import { pipeline, Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { restoreMessage, StreamRestorer } from './engine/restore.ts';
import { StreamParser, type StreamEvent } from './engine/stream.ts';
import type { TokenMap } from './engine/token-map.ts';
import type { TrustOptions } from './engine/trust.ts';
import { passThrough, withoutHopByHop, type Relay } from './intercept.ts';
import type { ReplyRestorer, WatchDelta } from './providers/types.ts';

/** Pre-restore reply observation hooks used by `amygdala watch` when watchers are connected (#157). */
export interface ReplyObserver {
  readonly isActive: () => boolean;
  readonly onStart: () => void;
  readonly onDelta: (delta: WatchDelta) => void;
  readonly onEnd: () => void;
}

const DEFAULT_RESTORER: ReplyRestorer = {
  createStreamRestorer: restoringChunks,
  restoreWholeReply: restoreMessage,
};

/**
 * Puts real values back into a model reply. A stream is restored event by event as it arrives;
 * a whole JSON reply is restored at once; any other reply passes through. A reply that is still
 * compressed can't be read, so it becomes a 502 rather than placeholders reaching tools.
 */
export function restoringRelay(
  map: TokenMap,
  trust?: TrustOptions,
  restorer: ReplyRestorer = DEFAULT_RESTORER,
  observe?: ReplyObserver,
): Relay {
  return (reply, response) => {
    if (reply.headers['content-encoding'] !== undefined) {
      // Drained, not destroyed, so the upstream connection stays reusable.
      reply.resume();
      response.writeHead(502).end();
      return;
    }
    const type = String(reply.headers['content-type']);
    if (type.startsWith('text/event-stream')) {
      streamed(map, trust, restorer, observe)(reply, response);
    } else if (type.startsWith('application/json')) {
      whole(map, trust, restorer, observe)(reply, response);
    } else passThrough(reply, response);
  };
}

/** A reply stream restored chunk by chunk: the text to send for each chunk, then what was held. */
export interface ChunkRestorer {
  push(chunk: Buffer): string;
  end(): string;
}

/** The decoder, parser and restorer a streamed reply goes through, in that order. */
export function restoringChunks(map: TokenMap, trust?: TrustOptions): ChunkRestorer {
  // A UTF-8 character can arrive split across chunks; the decoder keeps its first bytes back.
  const decoder = new StringDecoder('utf8');
  const parser = new StreamParser();
  const restorer = new StreamRestorer(map, trust);
  const restored = (events: StreamEvent[]) => events.map((event) => restorer.push(event)).join('');
  return {
    push: (chunk) => restored(parser.push(decoder.write(chunk))),
    end: () => restored([...parser.push(decoder.end()), ...parser.end()]) + restorer.end(),
  };
}

const streamed =
  (
    map: TokenMap,
    trust: TrustOptions | undefined,
    restorer: ReplyRestorer,
    observe: ReplyObserver | undefined,
  ): Relay =>
  (reply, response) => {
    const headers = withoutHopByHop(reply.headers);
    // Restored text changes the length, so the stream goes out chunked.
    delete headers['content-length'];
    response.writeHead(reply.statusCode, headers);
    const chunks = restorer.createStreamRestorer(map, trust);
    // Observe raw upstream bytes before restoration, and only when someone is watching (#157).
    const observer =
      observe?.isActive() && restorer.createStreamObserver !== undefined
        ? (observe.onStart(), restorer.createStreamObserver(observe.onDelta))
        : undefined;
    let observerEnded = false;
    const endObserver = () => {
      if (observer === undefined || observerEnded) return;
      observerEnded = true;
      observer.end();
      observe?.onEnd();
    };
    const restore = new Transform({
      transform(chunk: Buffer, encoding, done) {
        observer?.push(chunk);
        done(null, chunks.push(chunk));
      },
      flush(done) {
        endObserver();
        done(null, chunks.end());
      },
    });
    pipeline(reply, restore, response, () => {
      endObserver();
    });
  };

const whole =
  (
    map: TokenMap,
    trust: TrustOptions | undefined,
    restorer: ReplyRestorer,
    observe: ReplyObserver | undefined,
  ): Relay =>
  (reply, response) => {
    const chunks: Buffer[] = [];
    reply.on('data', (chunk: Buffer) => chunks.push(chunk));
    reply.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (observe?.isActive() && restorer.observeWholeReply !== undefined) {
        observe.onStart();
        restorer.observeWholeReply(raw, observe.onDelta);
        observe.onEnd();
      }
      const body = restorer.restoreWholeReply(raw, map, trust);
      response.writeHead(reply.statusCode, {
        ...withoutHopByHop(reply.headers),
        'content-length': Buffer.byteLength(body),
      });
      response.end(body);
    });
  };
