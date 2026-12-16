import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { agyProvider } from '../src/providers/agy.ts';
import { claudeProvider } from '../src/providers/claude.ts';
import { extractTags } from '../src/providers/tags.ts';
import type { WatchDelta } from '../src/providers/types.ts';
import type { Decision } from '../src/scrub.ts';
import {
  createWatchFormatter,
  createWatchHub,
  parseDurationMs,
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
  test('should extract XML-like tag blocks in linear time without losing surrounding or unclosed text', () => {
    expect(
      extractTags('before <tag>one</tag> mid <tag>   </tag> <tag>two</tag> after', ['tag']),
    ).toEqual({ extracted: ['one', 'two'], rest: 'before  mid   after' });
    expect(extractTags('plain <tag>unclosed text', ['tag'])).toEqual({
      extracted: [],
      rest: 'plain <tag>unclosed text',
    });
  });

  test('should classify Claude user turns, system-reminder hooks, tool results, and internal helper calls without stripping content', () => {
    const textOnly = claudeProvider.inspectRequest?.({
      messages: [
        { role: 'user', content: 'older' },
        { role: 'assistant', content: 'reply' },
        { role: 'user', content: 'Check CUST_a2b3c4d5e6f7' },
      ],
    });
    expect(textOnly).toEqual({ kind: 'user', text: 'Check CUST_a2b3c4d5e6f7' });

    const consecutiveUsers = claudeProvider.inspectRequest?.({
      tools: [{ name: 'Bash' }],
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash' }] },
        { role: 'user', content: [{ type: 'tool_result', content: 'CUST_a2b3c4d5e6f7' }] },
        {
          role: 'user',
          content: [{ type: 'text', text: '<total_tokens>100 left</total_tokens>' }],
        },
      ],
    });
    expect(consecutiveUsers).toEqual({
      kind: 'tool_result',
      toolResults: ['CUST_a2b3c4d5e6f7'],
      hooks: ['100 left'],
    });
    expect(
      claudeProvider.inspectRequest?.({
        messages: [{ role: 'assistant', content: 'prefill' }],
      }),
    ).toEqual({ kind: 'user', text: 'prefill' });

    const rich = claudeProvider.inspectRequest?.({
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: '<system-reminder>UserPromptSubmit hook: 4.2% context</system-reminder>',
            },
            { type: 'text', text: 'Look up CUST_a2b3c4d5e6f7' },
            { type: 'tool_result', content: 'ok' },
            { type: 'tool_result', content: [{ type: 'text', text: 'nested' }] },
            { type: 'tool_result', content: { raw: 1 } },
            { type: 'tool_use', name: 'read_file' },
            { type: 'image' },
            {},
            'raw',
          ],
        },
      ],
    });
    expect(rich).toEqual({
      kind: 'user',
      text: 'Look up CUST_a2b3c4d5e6f7\ntool_use read_file\n[image]\n[block]\nraw',
      hooks: ['UserPromptSubmit hook: 4.2% context'],
      toolResults: ['ok', 'nested', '{"raw":1}'],
    });

    const toolOnly = claudeProvider.inspectRequest?.({
      system: 'Main agent prompt mentioning title and session.',
      tools: [{ name: 'Bash' }],
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash' }] },
        {
          role: 'user',
          content: [
            { type: 'tool_result', content: 'CUST_a2b3c4d5e6f7 | MOL_bxc6avfzgq7w' },
            { type: 'text', text: '<system-reminder>hook note</system-reminder>' },
          ],
        },
        {
          role: 'system',
          content: [
            { type: 'text', text: 'The following deferred tools are now available' },
            { type: 'text', text: '<total_tokens>1000 tokens left</total_tokens>' },
          ],
        },
      ],
    });
    expect(toolOnly).toEqual({
      kind: 'tool_result',
      toolResults: ['CUST_a2b3c4d5e6f7 | MOL_bxc6avfzgq7w'],
      hooks: ['hook note', 'The following deferred tools are now available', '1000 tokens left'],
    });

    const agentWithTools = claudeProvider.inspectRequest?.({
      system: 'Main agent prompt mentioning title and session.',
      tools: [{ name: 'Bash' }],
      messages: [
        { role: 'user', content: 'Run one bash command' },
        { role: 'system', content: 'SessionStart:startup hook success: ready' },
      ],
    });
    expect(agentWithTools).toEqual({
      kind: 'user',
      text: 'Run one bash command',
      hooks: ['SessionStart:startup hook success: ready'],
    });

    const titleBySession = claudeProvider.inspectRequest?.({
      messages: [{ role: 'user', content: '<session>pull compounds</session>\nWrite a title.' }],
    });
    expect(titleBySession).toEqual({
      kind: 'internal',
      label: 'title',
      text: '<session>pull compounds</session>\nWrite a title.',
    });

    const titleBySystem = claudeProvider.inspectRequest?.({
      system: [{ type: 'text', text: 'Write a 3-5 word title for this session.' }, 'skip'],
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(titleBySystem).toEqual({ kind: 'internal', label: 'title', text: 'hello' });

    const suggest = claudeProvider.inspectRequest?.({
      messages: [{ role: 'user', content: '[SUGGESTION MODE: suggest next prompt]' }],
    });
    expect(suggest).toEqual({
      kind: 'internal',
      label: 'suggest',
      text: '[SUGGESTION MODE: suggest next prompt]',
    });

    const recap = claudeProvider.inspectRequest?.({
      tools: [{ name: 'Bash' }],
      messages: [
        {
          role: 'user',
          content: 'The user stepped away and is coming back. Recap in under 40 words.',
        },
      ],
    });
    expect(recap).toEqual({
      kind: 'internal',
      label: 'recap',
      text: 'The user stepped away and is coming back. Recap in under 40 words.',
    });

    const topic = claudeProvider.inspectRequest?.({
      system: 'Analyze if this message indicates a new conversation topic (isNewTopic).',
      messages: [{ role: 'user', content: 'compute descriptors' }],
    });
    expect(topic).toEqual({
      kind: 'internal',
      label: 'topic',
      text: 'compute descriptors',
    });

    const hookOnly = claudeProvider.inspectRequest?.({
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: '<system-reminder>only</system-reminder>' }],
        },
      ],
    });
    expect(hookOnly).toEqual({ kind: 'user', hooks: ['only'] });

    const internalEmpty = claudeProvider.inspectRequest?.({
      system: 'Write a title for this session.',
      messages: [{ role: 'user', content: [{ type: 'text', text: '   ' }] }],
    });
    expect(internalEmpty).toEqual({ kind: 'internal', label: 'title' });

    // Real recorded Claude Code wire fixtures with trailing `role: "system"` messages
    const fixtureRoot = join(import.meta.dirname, 'fixtures', 'claude-code');
    const threadFirst: unknown = JSON.parse(
      readFileSync(join(fixtureRoot, 'thread-first', 'request.json'), 'utf8'),
    );
    const inspectedFirst = claudeProvider.inspectRequest?.(threadFirst);
    expect(inspectedFirst?.kind).toBe('user');
    expect(inspectedFirst?.text).toContain('Read customers.csv');
    expect(inspectedFirst?.hooks?.length).toBeGreaterThanOrEqual(4);

    const threadDelta: unknown = JSON.parse(
      readFileSync(join(fixtureRoot, 'thread-delta', 'request.json'), 'utf8'),
    );
    const inspectedDelta = claudeProvider.inspectRequest?.(threadDelta);
    expect(inspectedDelta?.kind).toBe('tool_result');
    expect(inspectedDelta?.toolResults?.[0]).toContain('This Bash command contains');
    expect(inspectedDelta?.hooks).toHaveLength(1);
  });

  test('should return undefined when a Claude body has no inspectable messages', () => {
    expect(claudeProvider.inspectRequest?.(null)).toBeUndefined();
    expect(claudeProvider.inspectRequest?.({ messages: [] })).toBeUndefined();
    expect(claudeProvider.inspectRequest?.({ messages: ['bad'] })).toBeUndefined();
    expect(
      claudeProvider.inspectRequest?.({ messages: [{ role: 'user', content: 42 }] }),
    ).toBeUndefined();
    expect(
      claudeProvider.inspectRequest?.({ messages: [{ role: 'user', content: [] }] }),
    ).toBeUndefined();
    expect(
      claudeProvider.inspectRequest?.({
        messages: [{ role: 'user', content: [{ type: 'text', text: '   ' }] }],
      }),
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

  test('should classify agy user turns, SYSTEM_MESSAGE hooks, functionResponse tool results, and internal requestType calls without stripping content', () => {
    const rich = agyProvider.inspectRequest?.({
      request: {
        contents: [
          { role: 'user', parts: [{ text: 'old' }] },
          { role: 'model', parts: [{ text: 'reply' }] },
          {
            role: 'user',
            parts: [
              'bad',
              { thought: true, text: 'skip thought' },
              {
                text: '<USER_REQUEST>Check CUST_a2b3c4d5e6f7</USER_REQUEST><ADDITIONAL_METADATA>time=now</ADDITIONAL_METADATA><SYSTEM_MESSAGE>[context] 5%</SYSTEM_MESSAGE><USER_SETTINGS_CHANGE>Model changed</USER_SETTINGS_CHANGE>trailing',
              },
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
    expect(rich).toEqual({
      kind: 'user',
      text: 'Check CUST_a2b3c4d5e6f7\ntrailing\ntool_use read_file\n[image]\n[document]\n[part]',
      hooks: ['[context] 5%', 'time=now', 'Model changed'],
      toolResults: ['run_command: {"output":"MOL_223344556677"}', 'echo: plain'],
    });

    const unwrapped = agyProvider.inspectRequest?.({
      contents: [{ role: 'user', parts: [{ text: 'direct' }] }],
    });
    expect(unwrapped).toEqual({ kind: 'user', text: 'direct' });

    const toolOnly = agyProvider.inspectRequest?.({
      request: {
        contents: [
          {
            role: 'user',
            parts: [
              { functionResponse: { name: 'read_file', response: 'MOL_223344556677' } },
              { text: '<SYSTEM_MESSAGE>[context] 7%</SYSTEM_MESSAGE>' },
            ],
          },
        ],
      },
    });
    expect(toolOnly).toEqual({
      kind: 'tool_result',
      toolResults: ['read_file: MOL_223344556677'],
      hooks: ['[context] 7%'],
    });

    const checkpoint = agyProvider.inspectRequest?.({
      requestType: 'checkpoint',
      request: { contents: [{ role: 'user', parts: [{ text: 'summarize checkpoint' }] }] },
    });
    expect(checkpoint).toEqual({
      kind: 'internal',
      label: 'checkpoint',
      text: 'summarize checkpoint',
    });

    const emptyWebSearch = agyProvider.inspectRequest?.({
      requestType: 'web_search',
      request: { contents: [{ role: 'user', parts: [{ text: '   ' }] }] },
    });
    expect(emptyWebSearch).toEqual({ kind: 'internal', label: 'web_search' });

    const hookOnly = agyProvider.inspectRequest?.({
      request: {
        contents: [{ role: 'user', parts: [{ text: '<SYSTEM_MESSAGE>ping</SYSTEM_MESSAGE>' }] }],
      },
    });
    expect(hookOnly).toEqual({ kind: 'user', hooks: ['ping'] });

    const trailingUserWithPreamble = agyProvider.inspectRequest?.({
      request: {
        contents: [
          { role: 'user', parts: [{ text: 'earlier' }] },
          { role: 'model', parts: [{ text: 'prior reply' }] },
          {
            role: 'user',
            parts: [
              {
                text: '<USER_REQUEST>Investigate CUST_a2b3c4d5e6f7</USER_REQUEST><ADDITIONAL_METADATA>time=now</ADDITIONAL_METADATA>',
              },
            ],
          },
          {
            role: 'user',
            parts: [
              {
                text: 'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[context] 12.0%\n</SYSTEM_MESSAGE>',
              },
            ],
          },
        ],
      },
    });
    expect(trailingUserWithPreamble).toEqual({
      kind: 'user',
      text: 'Investigate CUST_a2b3c4d5e6f7',
      hooks: ['time=now', '[context] 12.0%'],
    });

    const toolWithPreambleHook = agyProvider.inspectRequest?.({
      request: {
        contents: [
          { role: 'model', parts: [{ functionCall: { name: 'read_file', args: {} } }] },
          {
            role: 'user',
            parts: [
              { functionResponse: { name: 'read_file', response: 'ok' } },
              {
                text: 'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system.\n\n<SYSTEM_MESSAGE>\n[context] 13.0%\n</SYSTEM_MESSAGE>',
              },
            ],
          },
        ],
      },
    });
    expect(toolWithPreambleHook).toEqual({
      kind: 'tool_result',
      toolResults: ['read_file: ok'],
      hooks: ['[context] 13.0%'],
    });

    const agyClassify = agyProvider.inspectRequest?.({
      request: {
        contents: [{ role: 'user', parts: [{ text: 'Classify the following command.\nls -la' }] }],
      },
    });
    expect(agyClassify).toEqual({
      kind: 'internal',
      label: 'classify',
      text: 'Classify the following command.\nls -la',
    });

    const modelOnly = agyProvider.inspectRequest?.({
      request: { contents: [{ role: 'model', parts: [{ text: 'prefill' }] }] },
    });
    expect(modelOnly).toEqual({ kind: 'user', text: 'prefill' });
  });

  test('should return undefined when an agy body has no contents', () => {
    expect(agyProvider.inspectRequest?.(null)).toBeUndefined();
    expect(agyProvider.inspectRequest?.({ request: { contents: [] } })).toBeUndefined();
    expect(agyProvider.inspectRequest?.({ request: { contents: ['bad'] } })).toBeUndefined();
    expect(
      agyProvider.inspectRequest?.({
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
  test('should render turn dividers, highlighted YOU and provider badges, purple tool results, thin calling-tool rails, and blue internal calls', () => {
    const format = createWatchFormatter({ color: true });

    // Network telemetry & blocked requests
    const netFwd = format({
      type: 'out',
      id: 1,
      time: '2026-12-10T15:00:00.000Z',
      provider: 'claude',
      model: false,
      decision: { ...DECISION, path: '/api/event_logging/v2/batch', action: 'forwarded', hits: {} },
    });
    expect(netFwd).toContain('│ net');
    expect(netFwd).toContain('[claude]');
    expect(netFwd).toContain('(forwarded)');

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
    expect(blocked).toContain('\x1b[41;97;1m BLOCKED \x1b[0m');
    expect(blocked).toContain('(a compressed body cannot be scanned)');

    // Internal helper call + blue reply
    const internalOut = format({
      type: 'out',
      id: 3,
      time: '2026-12-10T15:00:02.000Z',
      provider: 'claude',
      model: true,
      decision: { ...DECISION, action: 'forwarded', hits: {} },
      request: { kind: 'internal', label: 'title', text: 'line1\nline2', hooks: ['h1\nh2'] },
    });
    expect(internalOut).toContain('\x1b[34;1m│ internal\x1b[0m');
    expect(internalOut).toContain('[claude:title]');
    expect(internalOut).toContain('line2');
    expect(internalOut).toContain('hook: h1');
    expect(internalOut).toContain('      h2');

    format({
      type: 'in-start',
      id: 3,
      time: '2026-12-10T15:00:02.000Z',
      provider: 'claude',
      host: 'api.anthropic.com',
      path: '/v1/messages',
    });
    format({
      type: 'in-delta',
      id: 3,
      provider: 'claude',
      delta: { kind: 'text', text: '{"title":"Demo"}\nsecond' },
    });
    const internalIn = format({
      type: 'in-end',
      id: 3,
      time: '2026-12-10T15:00:03.000Z',
      provider: 'claude',
    });
    expect(internalIn).toContain('\x1b[34;1m↳\x1b[0m');
    expect(internalIn).toContain('{"title":"Demo"}');
    expect(internalIn).toContain('second');

    // User turn 1 -> intermediate tool-calling reply -> purple tool result -> FINAL REPLY
    const turn1 = format({
      type: 'out',
      id: 4,
      time: '2026-12-10T15:00:04.000Z',
      provider: 'claude',
      model: true,
      decision: DECISION,
      request: {
        kind: 'user',
        text: 'Inspect CUST_a2b3c4d5e6f7',
        hooks: ['UserPromptSubmit hook: 4.2%'],
      },
    });
    expect(turn1).toContain('━━━ TURN 1 · CLAUDE ·');
    expect(turn1).toContain('\x1b[42;30;1m YOU \x1b[0m');
    expect(turn1).toContain('outbound (scrubbed)');
    expect(turn1).toContain('\x1b[33;1mCUST_a2b3c4d5e6f7\x1b[0m');
    expect(turn1).toContain('hook: UserPromptSubmit hook: 4.2%');

    // Intermediate calling-tool reply (thin cyan rail + magenta tool call)
    format({
      type: 'in-start',
      id: 4,
      time: '2026-12-10T15:00:04.000Z',
      provider: 'claude',
      host: 'api.anthropic.com',
      path: '/v1/messages',
    });
    format({ type: 'in-delta', id: 4, provider: 'claude', delta: { kind: 'thinking' } });
    format({
      type: 'in-delta',
      id: 4,
      provider: 'claude',
      delta: { kind: 'text', text: 'Querying ' },
    });
    format({
      type: 'in-delta',
      id: 4,
      provider: 'claude',
      delta: { kind: 'text', text: 'CUST_a2b3c4d5e6f7…' },
    });
    format({
      type: 'in-delta',
      id: 4,
      provider: 'claude',
      delta: { kind: 'tool_start', name: 'db_query' },
    });
    format({
      type: 'in-delta',
      id: 4,
      provider: 'claude',
      delta: { kind: 'tool_args', text: '{"id":"CUST_a2b3c4d5e6f7"}' },
    });
    const callReply = format({
      type: 'in-end',
      id: 4,
      time: '2026-12-10T15:00:05.000Z',
      provider: 'claude',
    });
    expect(callReply).toContain('claude (calling tool)');
    expect(callReply).toContain('[thinking]');
    expect(callReply).toContain('\x1b[35;1mtool: db_query\x1b[0m');
    expect(callReply).toContain('\x1b[33;1mCUST_a2b3c4d5e6f7\x1b[0m\x1b[35;1m"}');
    expect(callReply).not.toContain('\x1b[46;30;1m CLAUDE \x1b[0m');

    // Tool result round-trip (bold purple header!)
    const toolResOut = format({
      type: 'out',
      id: 5,
      time: '2026-12-10T15:00:06.000Z',
      provider: 'claude',
      model: true,
      decision: DECISION,
      request: { kind: 'tool_result', toolResults: ['CUST_a2b3c4d5e6f7 | MOL_bxc6avfzgq7w'] },
    });
    expect(toolResOut).toContain('\x1b[35;1mresult (scrubbed · \x1b[0m');
    expect(toolResOut).toContain('\x1b[33;1mMOL_bxc6avfzgq7w\x1b[0m');

    // Final reply (thick cyan rail + highlighted CLAUDE badge!)
    format({
      type: 'in-start',
      id: 5,
      time: '2026-12-10T15:00:06.000Z',
      provider: 'claude',
      host: 'api.anthropic.com',
      path: '/v1/messages',
    });
    format({ type: 'in-delta', id: 5, provider: 'claude', delta: { kind: 'thinking' } });
    format({
      type: 'in-delta',
      id: 5,
      provider: 'claude',
      delta: { kind: 'text', text: 'Here is CUST_a2b3c4d5e6f7\nDone.' },
    });
    const finalReply = format({
      type: 'in-end',
      id: 5,
      time: '2026-12-10T15:00:07.000Z',
      provider: 'claude',
    });
    expect(finalReply).toContain('\x1b[36;1m┃\x1b[0m \x1b[46;30;1m CLAUDE \x1b[0m');
    expect(finalReply).toContain('pre-restore · [thinking]');
    expect(finalReply).toContain('\x1b[33;1mCUST_a2b3c4d5e6f7\x1b[0m');
    expect(finalReply).toContain('Done.');
  });

  test('should buffer concurrent inbound replies per request id so interleaved network or internal events never tear output', () => {
    const format = createWatchFormatter({ color: false });

    const outMain = format({
      type: 'out',
      id: 10,
      time: '2026-12-10T15:00:00.000Z',
      provider: 'claude',
      model: true,
      decision: { ...DECISION, action: 'forwarded', hits: {} },
      request: { kind: 'user', text: 'explain this' },
    });
    expect(outMain).toContain('TURN 1 · CLAUDE');

    // Main reply starts streaming...
    expect(
      format({
        type: 'in-start',
        id: 10,
        time: '2026-12-10T15:00:01.000Z',
        provider: 'claude',
        host: 'api.anthropic.com',
        path: '/v1/messages',
      }),
    ).toBe('');
    expect(
      format({
        type: 'in-delta',
        id: 10,
        provider: 'claude',
        delta: { kind: 'text', text: 'Part one ' },
      }),
    ).toBe('');

    // Interleaved network ping + concurrent internal suggest call + reply!
    const netPing = format({
      type: 'out',
      id: 11,
      time: '2026-12-10T15:00:02.000Z',
      provider: 'claude',
      model: false,
      decision: {
        ...DECISION,
        host: 'downloads.claude.ai',
        path: '/latest',
        action: 'forwarded',
        hits: {},
      },
    });
    expect(netPing).toContain('│ net');
    expect(netPing).toContain('downloads.claude.ai/latest');

    const suggestOut = format({
      type: 'out',
      id: 12,
      time: '2026-12-10T15:00:02.000Z',
      provider: 'claude',
      model: true,
      decision: DECISION,
      request: { kind: 'internal', label: 'suggest', text: '[SUGGESTION MODE]' },
    });
    expect(suggestOut).toContain('claude:suggest');

    // Main reply finishes cleanly as one unbroken block
    format({
      type: 'in-delta',
      id: 10,
      provider: 'claude',
      delta: { kind: 'text', text: 'and part two.' },
    });
    const finalOut = format({
      type: 'in-end',
      id: 10,
      time: '2026-12-10T15:00:03.000Z',
      provider: 'claude',
    });
    expect(finalOut).toContain('┃  CLAUDE ');
    expect(finalOut).toContain('┃ Part one and part two.');
    // Duplicate in-end or orphan delta is a safe no-op
    expect(
      format({ type: 'in-end', id: 10, time: '2026-12-10T15:00:03.000Z', provider: 'claude' }),
    ).toBe('');
    expect(
      format({ type: 'in-delta', id: 999, provider: 'claude', delta: { kind: 'text', text: 'x' } }),
    ).toBe('');
  });

  test('should cap oversized blocks with an ellipsis and handle edge-case replies cleanly', () => {
    const format = createWatchFormatter({ color: true, maxBlockChars: 40 });
    const rendered = format({
      type: 'out',
      id: 1,
      time: '2026-12-10T15:00:00.000Z',
      provider: 'agy',
      model: true,
      decision: DECISION,
      request: { kind: 'user', text: `CUST_a2b3c4d5e6f7 ${'x'.repeat(100)}` },
    });
    expect(rendered).toContain('\x1b[33;1mCUST_a2b3c4d5e6f7\x1b[0m');
    expect(rendered).toContain('…');

    // Empty reply with no thinking produces empty output; thinking-only still renders provider badge
    format({
      type: 'in-start',
      id: 2,
      time: '2026-12-10T15:00:01.000Z',
      provider: 'agy',
      host: 'daily-cloudcode-pa.googleapis.com',
      path: '/v1internal:generateContent',
    });
    expect(
      format({ type: 'in-end', id: 2, time: '2026-12-10T15:00:02.000Z', provider: 'agy' }),
    ).toBe('');

    format({
      type: 'in-start',
      id: 20,
      time: '2026-12-10T15:00:01.000Z',
      provider: 'agy',
      host: 'daily-cloudcode-pa.googleapis.com',
      path: '/v1internal:generateContent',
    });
    format({ type: 'in-delta', id: 20, provider: 'agy', delta: { kind: 'thinking' } });
    expect(
      format({ type: 'in-end', id: 20, time: '2026-12-10T15:00:02.000Z', provider: 'agy' }),
    ).toContain('[thinking]');

    // Two text blocks around a tool call only show [thinking] once
    format({
      type: 'in-start',
      id: 21,
      time: '2026-12-10T15:00:01.000Z',
      provider: 'claude',
      host: 'api.anthropic.com',
      path: '/v1/messages',
    });
    format({ type: 'in-delta', id: 21, provider: 'claude', delta: { kind: 'thinking' } });
    format({
      type: 'in-delta',
      id: 21,
      provider: 'claude',
      delta: { kind: 'text', text: 'first' },
    });
    format({
      type: 'in-delta',
      id: 21,
      provider: 'claude',
      delta: { kind: 'tool_start', name: 'Read' },
    });
    format({
      type: 'in-delta',
      id: 21,
      provider: 'claude',
      delta: { kind: 'text', text: 'second' },
    });
    const multiText = format({
      type: 'in-end',
      id: 21,
      time: '2026-12-10T15:00:02.000Z',
      provider: 'claude',
    });
    expect(multiText.match(/\[thinking\]/g)).toHaveLength(1);
    expect(multiText).toContain('second');

    // Tool result with zero hits + tool_args arriving without prior tool_start + blank text before tool
    const noHitToolRes = format({
      type: 'out',
      id: 3,
      time: '2026-12-10T15:00:03.000Z',
      provider: 'agy',
      model: true,
      decision: { ...DECISION, action: 'forwarded', hits: {} },
      request: { kind: 'tool_result', toolResults: ['plain'] },
    });
    expect(noHitToolRes).toContain('result (scrubbed):');

    format({
      type: 'in-start',
      id: 3,
      time: '2026-12-10T15:00:03.000Z',
      provider: 'agy',
      host: 'daily-cloudcode-pa.googleapis.com',
      path: '/v1internal:generateContent',
    });
    format({ type: 'in-delta', id: 3, provider: 'agy', delta: { kind: 'text', text: '   ' } });
    format({
      type: 'in-delta',
      id: 3,
      provider: 'agy',
      delta: { kind: 'tool_args', text: '{"a":1}' },
    });
    format({
      type: 'in-delta',
      id: 3,
      provider: 'agy',
      delta: { kind: 'tool_start', name: 'noop' },
    });
    const oddToolReply = format({
      type: 'in-end',
      id: 3,
      time: '2026-12-10T15:00:04.000Z',
      provider: 'agy',
    });
    expect(oddToolReply).toContain('tool: tool');
    expect(oddToolReply).toContain('tool: noop');

    // Internal empty reply and internal tool reply
    format({
      type: 'out',
      id: 4,
      time: '2026-12-10T15:00:05.000Z',
      provider: 'agy',
      model: true,
      decision: { ...DECISION, action: 'forwarded', hits: {} },
      request: { kind: 'internal' },
    });
    format({
      type: 'in-start',
      id: 4,
      time: '2026-12-10T15:00:05.000Z',
      provider: 'agy',
      host: 'daily-cloudcode-pa.googleapis.com',
      path: '/v1internal:generateContent',
    });
    expect(
      format({ type: 'in-end', id: 4, time: '2026-12-10T15:00:06.000Z', provider: 'agy' }),
    ).toBe('');

    format({
      type: 'out',
      id: 5,
      time: '2026-12-10T15:00:06.000Z',
      provider: 'agy',
      model: true,
      decision: { ...DECISION, action: 'forwarded', hits: {} },
      request: { kind: 'internal', label: 'web_search' },
    });
    format({
      type: 'in-start',
      id: 5,
      time: '2026-12-10T15:00:06.000Z',
      provider: 'agy',
      host: 'daily-cloudcode-pa.googleapis.com',
      path: '/v1internal:generateContent',
    });
    format({
      type: 'in-delta',
      id: 5,
      provider: 'agy',
      delta: { kind: 'tool_start', name: 'search' },
    });
    expect(
      format({ type: 'in-end', id: 5, time: '2026-12-10T15:00:07.000Z', provider: 'agy' }),
    ).toContain('tool: search');

    // Bounded tracking map evicts oldest entries cleanly past 256 in-flight starts
    for (let i = 100; i < 370; i += 1) {
      format({
        type: 'in-start',
        id: i,
        time: '2026-12-10T15:00:08.000Z',
        provider: 'agy',
        host: 'h',
        path: '/p',
      });
    }
    expect(
      format({ type: 'in-end', id: 100, time: '2026-12-10T15:00:09.000Z', provider: 'agy' }),
    ).toBe('');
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
        request: { kind: 'user', text: 'CUST_a2b3c4d5e6f7', hooks: ['h1'] },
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
        delta: { kind: 'tool_start', name: 'Bash' },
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
    expect(out).toContain('TURN 1 · CLAUDE');
    expect(out).toContain('CUST_a2b3c4d5e6f7');
    expect(out).toContain('tool: Bash');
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
    ).toContain('TURN 1 · AGY');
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
        request: { kind: 'user', text: 'hi', hooks: ['h1'], toolResults: ['r1'] },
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
    // Malformed optional `request` fields are dropped cleanly while keeping the `out` event.
    expect(
      parseWatchEvent(
        JSON.stringify({
          type: 'out',
          id: 9,
          time: '2026-12-10T15:00:00.000Z',
          model: true,
          decision: DECISION,
          request: { kind: 'bogus' },
        }),
      ),
    ).toEqual({
      type: 'out',
      id: 9,
      time: '2026-12-10T15:00:00.000Z',
      model: true,
      decision: DECISION,
    });
    for (const badReq of [
      { kind: 'user', label: 1 },
      { kind: 'user', text: 1 },
      { kind: 'user', hooks: [1] },
      { kind: 'user', toolResults: 'bad' },
    ]) {
      const parsed = parseWatchEvent(
        JSON.stringify({
          type: 'out',
          id: 10,
          time: '2026-12-10T15:00:00.000Z',
          model: true,
          decision: DECISION,
          request: badReq,
        }),
      );
      expect(parsed?.type === 'out' && parsed.request).toBeUndefined();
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

  test('should collapse consecutive identical net lines and flush repeat count on the next distinct event', () => {
    const format = createWatchFormatter({ color: false });
    const blockedDecision: Decision = {
      ...DECISION,
      host: 'play.googleapis.com',
      path: '/log',
      action: 'blocked',
      reason: 'the body is not JSON',
      hits: {},
    };
    const pollDecision: Decision = {
      ...DECISION,
      host: 'aicode.googleapis.com',
      path: '/v1alpha:fetchConfig',
      action: 'forwarded',
      hits: {},
    };

    const first = format({
      type: 'out',
      id: 1,
      time: '2026-12-16T01:00:00.000Z',
      provider: 'agy',
      model: false,
      decision: blockedDecision,
    });
    expect(first).toContain('BLOCKED');
    expect(first).not.toContain('repeated');

    expect(
      format({
        type: 'out',
        id: 2,
        time: '2026-12-16T01:00:01.000Z',
        provider: 'agy',
        model: false,
        decision: blockedDecision,
      }),
    ).toBe('');
    expect(
      format({
        type: 'out',
        id: 3,
        time: '2026-12-16T01:00:02.000Z',
        provider: 'agy',
        model: false,
        decision: blockedDecision,
      }),
    ).toBe('');

    const nextNet = format({
      type: 'out',
      id: 4,
      time: '2026-12-16T01:00:03.000Z',
      provider: 'agy',
      model: false,
      decision: pollDecision,
    });
    expect(nextNet).toContain('(×2 repeated)');
    expect(nextNet).toContain('aicode.googleapis.com/v1alpha:fetchConfig');

    expect(
      format({
        type: 'out',
        id: 5,
        time: '2026-12-16T01:00:04.000Z',
        provider: 'agy',
        model: false,
        decision: pollDecision,
      }),
    ).toBe('');
    const userTurn = format({
      type: 'out',
      id: 6,
      time: '2026-12-16T01:00:05.000Z',
      provider: 'agy',
      model: true,
      decision: DECISION,
      request: { kind: 'user', text: 'hello' },
    });
    expect(userTurn).toContain('(×1 repeated)');
    expect(userTurn).toContain('TURN 1');
    expect(format.flush()).toBe('');

    // Trailing repeated net lines flush cleanly via format.flush() at EOF.
    format({
      type: 'out',
      id: 7,
      time: '2026-12-16T01:00:06.000Z',
      provider: 'agy',
      model: false,
      decision: blockedDecision,
    });
    format({
      type: 'out',
      id: 8,
      time: '2026-12-16T01:00:07.000Z',
      provider: 'agy',
      model: false,
      decision: blockedDecision,
    });
    expect(format.flush()).toContain('(×1 repeated)');
  });

  test('should parse --since duration strings and retain bounded in-memory history in WatchHub', () => {
    expect(parseDurationMs('30s')).toBe(30_000);
    expect(parseDurationMs('5m')).toBe(300_000);
    expect(parseDurationMs('1.5h')).toBe(5_400_000);
    expect(parseDurationMs('0m')).toBeUndefined();
    expect(parseDurationMs('-5m')).toBeUndefined();
    expect(parseDurationMs('5d')).toBeUndefined();
    expect(parseDurationMs('bogus')).toBeUndefined();

    const hub = createWatchHub({ maxHistoryBytes: 2048, maxHistoryEvents: 3 });
    expect(hub.hasWatchers()).toBe(true);
    expect(hub.snapshot()).toEqual([]);

    const t1 = '2026-12-16T01:00:00.000Z';
    const t2 = '2026-12-16T01:05:00.000Z';
    const t3 = '2026-12-16T01:10:00.000Z';
    hub.emit({ type: 'out', id: 1, time: t1, model: false, decision: DECISION });
    hub.emit({ type: 'out', id: 2, time: t2, model: false, decision: DECISION });
    hub.emit({ type: 'in-delta', id: 2, provider: 'agy', delta: { kind: 'text', text: 'hi' } });
    hub.emit({ type: 'out', id: 3, time: t3, model: false, decision: DECISION });

    // Max 3 events retained: event 1 was evicted.
    const lastAll = hub.snapshot({ last: 10 });
    expect(lastAll).toHaveLength(3);
    expect(lastAll[0]).toContain('"id":2');

    // --since filters by timestamp (in-delta inherits t2).
    const sinceT2 = hub.snapshot({ sinceMs: Date.parse(t2) });
    expect(sinceT2).toHaveLength(3);
    const sinceT3 = hub.snapshot({ sinceMs: Date.parse(t3) });
    expect(sinceT3).toHaveLength(1);
    expect(sinceT3[0]).toContain('"id":3');

    // --last slices from the filtered set.
    expect(hub.snapshot({ sinceMs: Date.parse(t2), last: 2 })).toHaveLength(2);
  });
});
