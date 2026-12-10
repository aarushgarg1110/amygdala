import { describe, test } from 'vitest';

describe('watch providers', () => {
  test.skip('should summarize the newest Claude message across text, tool_result, tool_use, and media blocks');
  test.skip('should return undefined when a Claude body has no messages');
  test.skip('should observe Claude SSE text, thinking, and tool_use deltas pre-restore');
  test.skip('should observe Claude whole JSON replies pre-restore');
  test.skip('should summarize the newest agy content across text, functionResponse, functionCall, and inlineData while skipping thoughts');
  test.skip('should return undefined when an agy body has no contents');
  test.skip('should observe agy SSE text, thinking, and functionCall parts pre-restore');
  test.skip('should observe agy whole JSON replies pre-restore');
});

describe('WatchHub', () => {
  test.skip('should report idle when no watchers are connected and skip serialization');
  test.skip('should broadcast NDJSON watch events to multiple connected watchers independently');
  test.skip('should unregister a watcher when it closes or errors');
  test.skip('should drop a slow watcher whose write buffer exceeds the cap without affecting others');
  test.skip('should close all connected watchers on closeAll');
});

describe('watch formatter', () => {
  test.skip('should paint outbound tokenized, forwarded, and blocked decisions with yellow hits and newest summary');
  test.skip('should truncate long outbound summaries with an ellipsis and highlight placeholders in yellow');
  test.skip('should stream inbound text, deduplicated dim thinking markers, and magenta tool calls with yellow placeholders');
  test.skip('should strip all ANSI escapes when color is false');
  test.skip('should filter events by provider id and by modelOnly');
  test.skip('should parse valid watch NDJSON lines and ignore malformed ones');
});
