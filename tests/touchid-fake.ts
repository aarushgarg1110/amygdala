// A stand-in for the Touch ID helper: records each call, writes a marker file on wrap, and
// answers unwraps as told. The marker holds the synthetic key so a test can see what was wrapped.
import { writeFileSync } from 'node:fs';
import type { Availability, TouchIdOps, Unwrapped } from '../src/touchid.ts';

export interface FakeOptions {
  readonly available?: Availability;
  readonly unwrap?: Unwrapped | (() => Unwrapped);
  readonly wrapError?: Error;
}

export function fakeTouchId(options: FakeOptions = {}) {
  const calls: string[] = [];
  const wrapped = new Map<string, string>();
  const ops: TouchIdOps = {
    available: () => {
      calls.push('available');
      return options.available ?? { ok: true };
    },
    wrap: (file, keyHex) => {
      calls.push(`wrap ${file}`);
      if (options.wrapError !== undefined) throw options.wrapError;
      writeFileSync(file, `wrapped ${keyHex}`);
      wrapped.set(file, keyHex);
    },
    unwrap: (file, reason) => {
      calls.push(`unwrap ${file} ${reason}`);
      const answer = options.unwrap ?? { kind: 'canceled' };
      return typeof answer === 'function' ? answer() : answer;
    },
  };
  return { calls, wrapped, ops };
}
