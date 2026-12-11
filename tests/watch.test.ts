import { EventEmitter } from 'node:events';
import { describe, expect, test } from 'vitest';
import { agyProvider } from '../src/providers/agy.ts';
import { claudeProvider } from '../src/providers/claude.ts';
import type { WatchDelta } from '../src/providers/types.ts';
import type { Decision } from '../src/scrub.ts';
import {
  createWatchFormatter,
  createWatchHub,
  parseWatchEvent,
  type WatchEvent,
  type WatchSink,
} from '../src/watch.ts';

class FakeSink extends EventEmitter implements WatchSink {
  readonly written: string[] = [];
  writableLength = 0;
  destroyed = false;
  failWrite = false;

  write(chunk: string): boolean {
    if (this.failWrite) throw new Error('broken pipe');
    this.written.push(chunk);
    return true;
  }

  destroy(): void {
    this.destroyed = true;
    this.emit('close');
  }
}

const DECISION: Decision = {
  host: 'api.anthropic.com',
  method: 'POST',
  path: '/v1/messages',
  action: 'tokenized',
  reason: undefined,
  hits: { 'pattern:customer-id': 1, 'smiles:structure': 2 },
  images: 0,
  documents: 0,
  thread: false,
};

const sse = (payload: unknown): Buffer =>
  Buffer.from(`data: ${JSON.stringify(payload)}\n\n`, 'utf8');

describe('watch providers', () => {
  test('should summarize the newest Claude message across text, tool_result, tool_use, and media blocks', () => {
    const textOnly = claudeProvider.summarizeRequest?.({
      messages: [
        { role: 'user', content: 'older' },
        { role: 'user', content: 'Check CUST_a2b3c4d5e6f7' },
      ],
    });
    expect(textOnly).toBe('Check CUST_a2b3c4d5e6f7');

    const rich = claudeProvider.summarizeRequest?.({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Look up CUST_a2b3c4d5e6f7' },
            { type: 'tool_result', content: 'ok' },
            { type: 'tool_result', content: [{ type: 'text', text: 'nested' }] },
            { type: 'tool_use', name: 'read_file' },
            { type: 'image' },
            {},
            'raw',
          ],
        },
      ],
    });
    expect(rich).toContain('Look up CUST_a2b3c4d5e6f7');
    expect(rich).toContain('tool_result: ok');
    expect(rich).toContain('tool_result: [{"type":"text","text":"nested"}]');
    expect(rich).toContain('tool_use read_file');
    expect(rich).toContain('[image]');
    expect(rich).toContain('[block]');
    expect(rich).toContain('raw');
  });

  test('should return undefined when a Claude body has no messages', () => {
    expect(claudeProvider.summarizeRequest?.(null)).toBeUndefined();
    expect(claudeProvider.summarizeRequest?.({ messages: [] })).toBeUndefined();
    expect(claudeProvider.summarizeRequest?.({ messages: ['bad'] })).toBeUndefined();
    expect(
      claudeProvider.summarizeRequest?.({ messages: [{ role: 'user', content: 42 }] }),
    ).toBeUndefined();
    expect(
      claudeProvider.summarizeRequest?.({ messages: [{ role: 'user', content: [] }] }),
    ).toBeUndefined();
  });

  test('should observe Claude SSE text, thinking, and tool_use deltas pre-restore', () => {
    const deltas: WatchDelta[] = [];
    const observer = claudeProvider.createStreamObserver?.((d) => deltas.push(d));
    expect(observer).toBeDefined();
    observer?.push(
      Buffer.concat([
        Buffer.from('data: not-json\n\n', 'utf8'),
        sse({ type: 'content_block_start', content_block: { type: 'thinking' } }),
        sse({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmm' } }),
        sse({ type: 'content_block_start', content_block: { type: 'text' } }),
        sse({
          type: 'content_block_delta',
          delta: { type: 'text_delta', text: 'Hi CUST_a2b3c4d5e6f7' },
        }),
        sse({
          type: 'content_block_start',
          content_block: { type: 'tool_use', name: 'run_command' },
        }),
        sse({
          type: 'content_block_delta',
          delta: { type: 'input_json_delta', partial_json: '{"id":"CUST_a2b3c4d5e6f7"}' },
        }),
        sse({ type: 'message_stop' }),
      ]),
    );
    observer?.end();
    expect(deltas).toEqual([
      { kind: 'thinking' },
      { kind: 'thinking' },
      { kind: 'text', text: 'Hi CUST_a2b3c4d5e6f7' },
      { kind: 'tool_start', name: 'run_command' },
      { kind: 'tool_args', text: '{"id":"CUST_a2b3c4d5e6f7"}' },
    ]);
  });

  test('should observe Claude whole JSON replies pre-restore', () => {
    const deltas: WatchDelta[] = [];
    claudeProvider.observeWholeReply?.('not-json', (d) => deltas.push(d));
    claudeProvider.observeWholeReply?.(JSON.stringify({ ok: true }), (d) => deltas.push(d));
    claudeProvider.observeWholeReply?.(
      JSON.stringify({
        content: [
          'skip',
          { type: 'thinking', thinking: 'secret' },
          { type: 'text', text: 'Reply CUST_a2b3c4d5e6f7' },
          { type: 'tool_use', name: 'read_file', input: { Path: '/tmp/a' } },
          { type: 'tool_use', name: 'ping' },
        ],
      }),
      (d) => deltas.push(d),
    );
    expect(deltas).toEqual([
      { kind: 'thinking' },
      { kind: 'text', text: 'Reply CUST_a2b3c4d5e6f7' },
      { kind: 'tool_start', name: 'read_file' },
      { kind: 'tool_args', text: '{"Path":"/tmp/a"}' },
      { kind: 'tool_start', name: 'ping' },
    ]);
  });

  test('should summarize the newest agy content across text, functionResponse, functionCall, and inlineData while skipping thoughts', () => {
    const summary = agyProvider.summarizeRequest?.({
      request: {
        contents: [
          { role: 'user', parts: [{ text: 'old' }] },
          {
            role: 'user',
            parts: [
              'bad',
              { thought: true, text: 'skip thought' },
              { text: 'Check CUST_a2b3c4d5e6f7' },
              {
                functionResponse: { name: 'run_command', response: { output: 'MOL_223344556677' } },
              },
              { functionResponse: { name: 'echo', response: 'plain' } },
              { functionCall: { name: 'read_file', args: {} } },
              { inlineData: { mimeType: 'image/png', data: 'abc' } },
              { mimeType: 'application/pdf', data: 'def' },
              { unknown: true },
            ],
          },
        ],
      },
    });
    expect(summary).toContain('Check CUST_a2b3c4d5e6f7');
    expect(summary).not.toContain('skip thought');
    expect(summary).toContain('tool_result: run_command: {"output":"MOL_223344556677"}');
    expect(summary).toContain('tool_result: echo: plain');
    expect(summary).toContain('tool_use read_file');
    expect(summary).toContain('[image]');
    expect(summary).toContain('[document]');
    expect(summary).toContain('[part]');

    const unwrapped = agyProvider.summarizeRequest?.({
      contents: [{ role: 'user', parts: [{ text: 'direct' }] }],
    });
    expect(unwrapped).toBe('direct');
  });

  test('should return undefined when an agy body has no contents', () => {
    expect(agyProvider.summarizeRequest?.(null)).toBeUndefined();
    expect(agyProvider.summarizeRequest?.({ request: { contents: [] } })).toBeUndefined();
    expect(agyProvider.summarizeRequest?.({ request: { contents: ['bad'] } })).toBeUndefined();
    expect(
      agyProvider.summarizeRequest?.({
        request: { contents: [{ parts: [{ thought: true, text: 'only' }] }] },
      }),
    ).toBeUndefined();
  });

  test('should observe agy SSE text, thinking, and functionCall parts pre-restore', () => {
    const deltas: WatchDelta[] = [];
    const observer = agyProvider.createStreamObserver?.((d) => deltas.push(d));
    observer?.push(
      Buffer.concat([
        Buffer.from('data: not-json\n\n', 'utf8'),
        sse({
          response: { candidates: [{ content: { parts: [{ thought: true, text: 'thinking' }] } }] },
        }),
        sse({
          response: {
            candidates: [
              'skip',
              {
                content: {
                  parts: [
                    'skip',
                    { text: '' },
                    { text: 'Found CUST_a2b3c4d5e6f7' },
                    { functionCall: { name: 'run_command', args: { cmd: 'CUST_a2b3c4d5e6f7' } } },
                    { functionCall: { name: 'noop' } },
                  ],
                },
              },
            ],
          },
        }),
      ]),
    );
    observer?.end();
    expect(deltas).toEqual([
      { kind: 'thinking' },
      { kind: 'text', text: 'Found CUST_a2b3c4d5e6f7' },
      { kind: 'tool_start', name: 'run_command' },
      { kind: 'tool_args', text: '{"cmd":"CUST_a2b3c4d5e6f7"}' },
      { kind: 'tool_start', name: 'noop' },
    ]);
  });

  test('should observe agy whole JSON replies pre-restore', () => {
    const deltas: WatchDelta[] = [];
    agyProvider.observeWholeReply?.('not-json', (d) => deltas.push(d));
    agyProvider.observeWholeReply?.(JSON.stringify({ ok: true }), (d) => deltas.push(d));
    agyProvider.observeWholeReply?.(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Direct MOL_a2b3c4d5e6f7' }] } }],
      }),
      (d) => deltas.push(d),
    );
    expect(deltas).toEqual([{ kind: 'text', text: 'Direct MOL_a2b3c4d5e6f7' }]);
  });
});

describe('WatchHub', () => {
  test('should report idle when no watchers are connected and skip serialization', () => {
    const hub = createWatchHub();
    expect(hub.hasWatchers()).toBe(false);
    hub.emit({
      type: 'out',
      id: 1,
      time: '2026-12-10T15:00:00.000Z',
      provider: 'claude',
      model: true,
      decision: DECISION,
    });
    expect(hub.hasWatchers()).toBe(false);
  });

  test('should broadcast NDJSON watch events to multiple connected watchers independently', () => {
    const hub = createWatchHub();
    const a = new FakeSink();
    const b = new FakeSink();
    hub.add(a);
    hub.add(b);
    expect(hub.hasWatchers()).toBe(true);
    hub.emit({
      type: 'in-end',
      id: 2,
      time: '2026-12-10T15:00:01.000Z',
      provider: 'agy',
    });
    expect(a.written).toHaveLength(1);
    expect(b.written).toHaveLength(1);
    expect(a.written[0]).toBe(b.written[0]);
    expect(a.written[0]?.endsWith('\n')).toBe(true);
  });

  test('should unregister a watcher when it closes or errors', () => {
    const hub = createWatchHub();
    const a = new FakeSink();
    const b = new FakeSink();
    hub.add(a);
    hub.add(b);
    a.emit('close');
    b.emit('error');
    expect(b.destroyed).toBe(true);
    expect(hub.hasWatchers()).toBe(false);
  });

  test('should drop a slow watcher whose write buffer exceeds the cap without affecting others', () => {
    const hub = createWatchHub(100);
    const slow = new FakeSink();
    slow.writableLength = 101;
    const broken = new FakeSink();
    broken.failWrite = true;
    const healthy = new FakeSink();
    hub.add(slow);
    hub.add(broken);
    hub.add(healthy);
    hub.emit({ type: 'in-end', id: 3, time: '2026-12-10T15:00:02.000Z', provider: 'claude' });
    expect(slow.destroyed).toBe(true);
    expect(slow.written).toHaveLength(0);
    expect(broken.destroyed).toBe(true);
    expect(healthy.destroyed).toBe(false);
    expect(healthy.written).toHaveLength(1);
  });

  test('should close all connected watchers on closeAll', () => {
    const hub = createWatchHub();
    const a = new FakeSink();
    const b = new FakeSink();
    hub.add(a);
    hub.add(b);
    hub.closeAll();
    expect(a.destroyed).toBe(true);
    expect(b.destroyed).toBe(true);
    expect(hub.hasWatchers()).toBe(false);
  });
});

describe('watch formatter', () => {
  test('should paint outbound tokenized, forwarded, and blocked decisions with yellow hits and newest summary', () => {
    const format = createWatchFormatter({ color: true });
    const tokenized = format({
      type: 'out',
      id: 1,
      time: '2026-12-10T15:00:00.000Z',
      provider: 'claude',
      model: true,
      decision: DECISION,
      summary: 'Inspect CUST_a2b3c4d5e6f7',
    });
    expect(tokenized).toContain('\x1b[32mtokenized\x1b[0m');
    expect(tokenized).toContain('\x1b[33;1mpattern:customer-id=1\x1b[0m');
    expect(tokenized).toContain('[claude]');
    expect(tokenized).toContain('\x1b[33;1mCUST_a2b3c4d5e6f7\x1b[0m');

    const blocked = format({
      type: 'out',
      id: 2,
      time: 'not-a-date-15:00:01',
      provider: 'agy',
      model: false,
      decision: {
        ...DECISION,
        host: 'play.googleapis.com',
        path: '/log',
        action: 'blocked',
        reason: 'a compressed body cannot be scanned',
        hits: {},
      },
    });
    expect(blocked).toContain('\x1b[41;97;1m blocked \x1b[0m');
    expect(blocked).toContain('(a compressed body cannot be scanned)');
    expect(blocked).not.toContain('newest:');

    const forwarded = format({
      type: 'out',
      id: 3,
      time: '2026-12-10T15:00:02.000Z',
      model: false,
      decision: { ...DECISION, action: 'forwarded', hits: {} },
    });
    expect(forwarded).toContain('forwarded api.anthropic.com');
  });

  test('should truncate long outbound summaries with an ellipsis and highlight placeholders in yellow', () => {
    const format = createWatchFormatter({ color: true });
    const longText = `CUST_a2b3c4d5e6f7 ${'x'.repeat(700)}`;
    const rendered = format({
      type: 'out',
      id: 1,
      time: '2026-12-10T15:00:00.000Z',
      provider: 'agy',
      model: true,
      decision: DECISION,
      summary: longText,
    });
    expect(rendered).toContain('\x1b[33;1mCUST_a2b3c4d5e6f7\x1b[0m');
    expect(rendered).toContain('…');
    expect(rendered.length).toBeLessThan(850);
  });

  test('should stream inbound text, deduplicated dim thinking markers, and magenta tool calls with yellow placeholders', () => {
    const format = createWatchFormatter({ color: true });
    const out = [
      format({
        type: 'in-start',
        id: 1,
        time: '2026-12-10T15:00:00.000Z',
        provider: 'agy',
        host: 'daily-cloudcode-pa.googleapis.com',
        path: '/v1internal:streamGenerateContent',
      }),
      format({ type: 'in-delta', id: 1, provider: 'agy', delta: { kind: 'thinking' } }),
      format({ type: 'in-delta', id: 1, provider: 'agy', delta: { kind: 'thinking' } }),
      format({
        type: 'in-delta',
        id: 1,
        provider: 'agy',
        delta: { kind: 'text', text: 'Checking CUST_a2b3c4d5e6f7' },
      }),
      format({
        type: 'in-delta',
        id: 1,
        provider: 'agy',
        delta: { kind: 'tool_start', name: 'run_command' },
      }),
      format({
        type: 'in-delta',
        id: 1,
        provider: 'agy',
        delta: { kind: 'tool_args', text: '{"cmd":"echo CUST_a2b3c4d5e6f7"}' },
      }),
      format({ type: 'in-end', id: 1, time: '2026-12-10T15:00:01.000Z', provider: 'agy' }),
      format({ type: 'in-end', id: 1, time: '2026-12-10T15:00:01.000Z', provider: 'agy' }),
    ].join('');
    expect(out.match(/\[thinking\]/g)).toHaveLength(1);
    expect(out).toContain('\x1b[36m← in \x1b[0m');
    expect(out).toContain('\x1b[35mtool_use run_command\x1b[0m');
    expect(out).toContain('\x1b[33;1mCUST_a2b3c4d5e6f7\x1b[0m\x1b[35m"}');
    expect(out.endsWith('\n')).toBe(true);
  });

  test('should strip all ANSI escapes when color is false', () => {
    const format = createWatchFormatter({ color: false, provider: 'claude' });
    const out = [
      format({
        type: 'out',
        id: 1,
        time: '2026-12-10T15:00:00.000Z',
        provider: 'claude',
        model: true,
        decision: DECISION,
        summary: 'CUST_a2b3c4d5e6f7',
      }),
      format({
        type: 'in-start',
        id: 1,
        time: '2026-12-10T15:00:01.000Z',
        provider: 'claude',
        host: 'api.anthropic.com',
        path: '/v1/messages',
      }),
      format({
        type: 'in-delta',
        id: 1,
        provider: 'claude',
        delta: { kind: 'tool_args', text: '{"a":"CUST_a2b3c4d5e6f7"}' },
      }),
      format({ type: 'in-end', id: 1, time: '2026-12-10T15:00:02.000Z', provider: 'claude' }),
    ].join('');
    expect(out).not.toContain('\x1b[');
    expect(out).not.toContain('[claude]');
    expect(out).toContain('CUST_a2b3c4d5e6f7');
  });

  test('should filter events by provider id and by modelOnly', () => {
    const agyOnly = createWatchFormatter({ color: false, provider: 'agy', modelOnly: true });
    expect(
      agyOnly({
        type: 'out',
        id: 1,
        time: '2026-12-10T15:00:00.000Z',
        provider: 'claude',
        model: true,
        decision: DECISION,
      }),
    ).toBe('');
    expect(
      agyOnly({
        type: 'out',
        id: 2,
        time: '2026-12-10T15:00:00.000Z',
        provider: 'agy',
        model: false,
        decision: { ...DECISION, action: 'blocked', hits: {} },
      }),
    ).toBe('');
    expect(
      agyOnly({
        type: 'out',
        id: 3,
        time: '2026-12-10T15:00:00.000Z',
        provider: 'agy',
        model: true,
        decision: DECISION,
      }),
    ).toContain('→ out');
  });

  test('should parse valid watch NDJSON lines and ignore malformed ones', () => {
    const events: WatchEvent[] = [
      {
        type: 'out',
        id: 1,
        time: '2026-12-10T15:00:00.000Z',
        provider: 'agy',
        model: true,
        decision: DECISION,
        summary: 'hi',
      },
      { type: 'out', id: 2, time: '2026-12-10T15:00:00.000Z', model: false, decision: DECISION },
      {
        type: 'in-start',
        id: 1,
        time: '2026-12-10T15:00:00.000Z',
        provider: 'agy',
        host: 'h',
        path: '/p',
      },
      { type: 'in-delta', id: 1, provider: 'agy', delta: { kind: 'thinking' } },
      { type: 'in-delta', id: 1, provider: 'agy', delta: { kind: 'text', text: 'ok' } },
      { type: 'in-delta', id: 1, provider: 'agy', delta: { kind: 'tool_start', name: 'bash' } },
      { type: 'in-delta', id: 1, provider: 'agy', delta: { kind: 'tool_args', text: '{}' } },
      { type: 'in-end', id: 1, time: '2026-12-10T15:00:01.000Z', provider: 'agy' },
    ];
    for (const event of events) {
      expect(parseWatchEvent(JSON.stringify(event))).toEqual(event);
    }
    expect(parseWatchEvent('not-json')).toBeUndefined();
    expect(parseWatchEvent(JSON.stringify({ ok: true }))).toBeUndefined();
    expect(parseWatchEvent(JSON.stringify({ type: 'unknown', id: 1 }))).toBeUndefined();
    expect(
      parseWatchEvent(
        JSON.stringify({ type: 'in-delta', id: 1, provider: 'agy', delta: { kind: 'bad' } }),
      ),
    ).toBeUndefined();
    expect(
      parseWatchEvent(JSON.stringify({ type: 'in-delta', id: 1, provider: 'agy', delta: 'bad' })),
    ).toBeUndefined();
  });

  test.skip('should classify Claude user turns, system-reminder hooks, tool results, and internal helper calls without stripping content', () => {
    // Implemented in the watch UX commit (#157).
  });

  test.skip('should classify agy user turns, SYSTEM_MESSAGE hooks, functionResponse tool results, and internal requestType calls without stripping content', () => {
    // Implemented in the watch UX commit (#157).
  });

  test.skip('should render turn dividers, highlighted YOU and provider badges, purple tool results, thin calling-tool rails, and blue internal calls', () => {
    // Implemented in the watch UX commit (#157).
  });

  test.skip('should buffer concurrent inbound replies per request id so interleaved network or internal events never tear output', () => {
    // Implemented in the watch UX commit (#157).
  });
});
