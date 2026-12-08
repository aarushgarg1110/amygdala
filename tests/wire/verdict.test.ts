// D1a (#70): the wire test's verdict. Row numbers are #69's.
import { describe, test } from 'vitest';

const COUNTS = [
  { case: 'more requests than amygdala forwarded', seen: 4, invalid: true },
  { case: 'fewer requests than amygdala forwarded', seen: 2, invalid: true },
  { case: 'exactly the forwarded and tokenized ones, blocked left out', seen: 3, invalid: false },
];

describe('pass', () => {
  test.skip('passes when every value is found off, none on, the reply is whole and the counts match (P)', () =>
    undefined);
  test.skip('prints the route × off/on table', () => undefined);
});

describe('invalid', () => {
  test.skip('is invalid when a value is missing from the off-run (6)', () => undefined);
  test.skip("is invalid when a value is missing from Claude's on-run reply (6b)", () => undefined);
  test.skip.each(['off', 'on'])(
    'is invalid when an %s-run body cannot be decoded (6c)',
    () => undefined,
  );
  test.skip.each(COUNTS)('with $case the run is invalid: $invalid (5b)', () => undefined);
  test.skip('reports every reason, not only the first', () => undefined);
});

describe('leak', () => {
  test.skip('fails on an on-run hit, naming the value, route, form, request and place (7)', () =>
    undefined);
  test.skip('fails, not invalid, when a hit comes with invalid reasons, and reports both (7b)', () =>
    undefined);
});
