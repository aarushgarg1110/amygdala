// C3 (#94): the bench's helpers. Row numbers are the issue's.
import { describe, expect, test } from 'vitest';
import { columns, insane, percentile } from '../../wire/bench-stats.ts';

describe('bench helpers (3)', () => {
  test.each([
    { values: [5, 1, 4, 2, 3], p: 50, expected: 3 },
    { values: [5, 1, 4, 2, 3], p: 95, expected: 5 },
    { values: [...Array(100).keys()].map((n) => n + 1), p: 95, expected: 95 },
    { values: [...Array(100).keys()].map((n) => n + 1), p: 50, expected: 50 },
    { values: [7], p: 0, expected: 7 },
    { values: [], p: 50, expected: Number.NaN },
  ])('takes the nearest-rank p$p of $values.length values', ({ values, p, expected }) => {
    expect(percentile(values, p)).toBe(expected);
  });

  test('lays a table out in columns padded to their widest cell', () => {
    expect(columns([['sessions', 'ms'], ['1', '12.5'], ['15', ''], ['3']])).toEqual([
      'sessions  ms',
      '1         12.5',
      '15',
      '3',
    ]);
  });

  test('judges a run invalid when a request held a real ID or a reply a placeholder (2)', () => {
    expect(insane(['{"text":"CUST_ab2cd3ef"}'], ['CUST-0001 restored'])).toEqual([]);
    expect(insane(['{"text":"CUST-0001"}', '{"text":"CUST-0001"}'], ['ok'])).toEqual([
      'a request reached the upstream holding CUST-0001',
    ]);
    expect(insane(['{}'], ['still CUST_ab2cd3ef here'])).toEqual([
      'a reply kept the placeholder CUST_ab2cd3ef',
    ]);
    expect(insane([], [])).toEqual(['nothing was measured']);
    expect(insane(['{}'], [])).toEqual(['nothing was measured']);
  });
});
