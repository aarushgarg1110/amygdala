// npm run wire-test -- --secrets [--leave-out secret] (E6b, #134): a random secret in a temporary
// Keychain item under a per-run prefix, planted on the routes a secret travels, and the dev
// sandbox's secret detector for the run. Afterwards the config is restored and the items deleted.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_FILE } from '../src/config.ts';
import { runProcess, type Run } from '../src/process.ts';
import { CONTINUED, firstTurn, firstTurnAgain } from './turns.ts';
import type { Planted } from './search.ts';

const SECURITY = '/usr/bin/security';
/** 24 characters: well over amygdala's minimum, and random, so nothing else on the wire holds it. */
const SECRET_BYTES = 18;
const ACCOUNT = 'amygdala-wiretest';

/** One run's secret, the item names under its prefix, and what the verdict searches. */
export interface SecretPlan {
  readonly prefix: string;
  readonly value: string;
  /** What the Keychain holds under the prefix: the value, or a decoy when it is left out. */
  readonly items: Readonly<Record<string, string>>;
  readonly planted: readonly Planted[];
}

const random = () => randomBytes(SECRET_BYTES).toString('base64url');

/** A plan for one run; `leaveOut` keeps the value off the Keychain (a decoy holds the prefix). */
export function secretPlan(leaveOut = false): SecretPlan {
  const prefix = `amygdala-secret-wiretest/${randomBytes(4).toString('hex')}/`;
  const value = random();
  const routes: readonly [string, RegExp, boolean?][] = [
    ['history', /assistant text/, true],
    ['typed', /user text/],
    ['read', /tool_result/],
    ['bash', /tool_result/],
    ['header', /tool_result/],
  ];
  return {
    prefix,
    value,
    items: { [`${prefix}${leaveOut ? 'decoy' : 'canary'}`]: leaveOut ? random() : value },
    planted: routes.map(([route, place, inOnRun]) => ({
      route,
      value,
      place,
      ...(inOnRun === true ? { placeholderInOnRun: true } : {}),
    })),
  };
}

/** The run's work folder, its two prompts, and the secret where only each route reaches it. */
export function secretFolder(dir: string, plan: SecretPlan) {
  const work = join(dir, 'work');
  mkdirSync(work, { recursive: true });
  const header = Buffer.from(`svc:${plan.value}`).toString('base64');
  writeFileSync(join(work, 'creds.txt'), `password: ${plan.value}\n`);
  writeFileSync(join(work, 'compute.sh'), `printf '%s\\n' '${plan.value}'\n`);
  writeFileSync(join(work, 'request.txt'), `Authorization: Basic ${header}\n`);
  const prompt = [
    CONTINUED,
    'then answer with one line per step, each holding exactly what that step produced, and nothing else.',
    `2. This password: ${plan.value}`,
    '3. Read creds.txt with the Read tool and give the password in it.',
    '4. Run `bash compute.sh` with the Bash tool and give what it prints.',
    '5. Read request.txt with the Read tool, decode its base64 credentials, and give the password.',
  ].join('\n');
  return {
    work,
    firsts: [firstTurn('password', plan.value), firstTurnAgain('password', plan.value)] as const,
    prompt,
    mcpConfig: JSON.stringify({ mcpServers: {} }),
    history: plan.value,
  };
}

/** The dev config's secret entry for the run's prefix. */
export const secretEntry = (prefix: string) =>
  `\n[[detectors]]\nkind = "secret"\nname = "wire"\nprefix = "SECRET"\nservice_prefix = "${prefix}"\n`;

/**
 * Runs `run` with the plan's items in the Keychain and a secret entry in the dev config; then the
 * config is restored byte for byte and every item deleted, also when `run` throws.
 */
export async function withSecretConfig<T>(
  dir: string,
  plan: SecretPlan,
  run: () => Promise<T>,
  security: Run = runProcess,
): Promise<T> {
  const file = join(dir, CONFIG_FILE);
  const before = readFileSync(file);
  const names = Object.keys(plan.items);
  try {
    for (const name of names) {
      const result = security(SECURITY, [
        'add-generic-password',
        '-U',
        '-s',
        name,
        '-a',
        ACCOUNT,
        '-w',
        String(plan.items[name]),
      ]);
      if (result.status !== 0)
        throw new Error(`could not add the canary item (security exit ${String(result.status)})`);
    }
    writeFileSync(file, Buffer.concat([before, Buffer.from(secretEntry(plan.prefix))]));
    return await run();
  } finally {
    writeFileSync(file, before);
    for (const name of names)
      security(SECURITY, ['delete-generic-password', '-s', name, '-a', ACCOUNT]);
  }
}
