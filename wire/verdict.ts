// The wire test's verdict (#69): a leak, a run that proves nothing, or a pass.
import { search, type Planted, type Recorded } from './search.ts';

export const EXIT_PASS = 0;
export const EXIT_LEAK = 1;
export const EXIT_INVALID = 2;

/** What the two runs left behind. */
export interface Evidence {
  /** Claude Code straight to the recorder: the negative control. */
  readonly off: {
    readonly planted: readonly Planted[];
    readonly requests: readonly Recorded[];
  };
  /** Claude Code through amygdala to the recorder. */
  readonly on: {
    readonly planted: readonly Planted[];
    readonly requests: readonly Recorded[];
    /** Claude's reply as amygdala restored it: a value in it went to the model and back. */
    readonly reply: string;
    /** amygdala's own counts by action; a blocked request never reaches the recorder. */
    readonly decisions: Readonly<Record<'forwarded' | 'tokenized' | 'blocked', number>>;
  };
  /** Hosts the off-run's recorder tunneled without reading them. */
  readonly tunneled: readonly string[];
}

export interface Verdict {
  readonly exitCode: number;
  readonly report: string;
}

const about = (request: Recorded) =>
  `request ${String(request.n)} (${request.method} ${request.host}${request.url})`;

const same = (a: Planted, b: Planted) => a.route === b.route && a.value === b.value;

const COLUMNS = ['route', 'off', 'on', 'reply'] as const;
type Row = Readonly<Record<(typeof COLUMNS)[number], string>>;
const HEADER: Row = { route: 'route', off: 'off', on: 'on', reply: 'on reply' };

/** The header and `rows`, each column padded to its widest cell. */
function table(rows: readonly Row[]): string[] {
  const all = [HEADER, ...rows];
  const width = (column: (typeof COLUMNS)[number]) =>
    Math.max(...all.map((row) => row[column].length));
  return all.map((row) =>
    COLUMNS.map((column) => row[column].padEnd(width(column)))
      .join('  ')
      .trimEnd(),
  );
}

/**
 * The verdict on two runs. Any hit in the on-run is a leak, whatever else went wrong. Otherwise
 * the run is invalid when the control missed a value, a route never happened, a body couldn't be
 * read or the counts disagree, since a clean on-run would then prove nothing. Every reason is given.
 */
export function verdict(evidence: Evidence): Verdict {
  const { off, on } = evidence;
  const offFound = search(off.requests, off.planted);
  const onFound = search(on.requests, on.planted);
  const reasons: string[] = [];

  const missedByControl = off.planted.filter(
    (planted) => !offFound.hits.some((hit) => same(hit, planted)),
  );
  for (const planted of missedByControl) {
    reasons.push(
      `the off-run never carried ${planted.value} (${planted.route}), so a leak there could not have been seen`,
    );
  }
  const notInReply = on.planted.filter((planted) => !on.reply.includes(planted.value));
  for (const planted of notInReply) {
    reasons.push(
      `Claude's on-run reply lacks ${planted.value} (${planted.route}), so that route never happened`,
    );
  }
  for (const [run, found] of [
    ['off', offFound],
    ['on', onFound],
  ] as const) {
    for (const { request, reason } of found.undecodable) {
      reasons.push(`the ${run}-run's ${about(request)} has a body that can't be read: ${reason}`);
    }
  }
  const { forwarded, tokenized, blocked } = on.decisions;
  const sent = forwarded + tokenized;
  if (on.requests.length !== sent) {
    reasons.push(
      `the recorder saw ${String(on.requests.length)} on-run requests but amygdala sent ${String(sent)} (forwarded + tokenized)`,
    );
  }
  const leaks = onFound.hits.map(
    (hit) =>
      `LEAK ${hit.value} (${hit.route}) as ${hit.form} in the on-run's ${about(hit.request)}, ${hit.where}`,
  );

  const routes = [...new Set([...off.planted, ...on.planted].map((planted) => planted.route))];
  const rows = routes.map((route) => ({
    route,
    off: missedByControl.some((planted) => planted.route === route) ? 'missing' : 'found',
    on: `${String(onFound.hits.filter((hit) => hit.route === route).length)} hits`,
    reply: notInReply.some((planted) => planted.route === route) ? 'missing' : 'whole',
  }));
  const exitCode = leaks.length > 0 ? EXIT_LEAK : reasons.length > 0 ? EXIT_INVALID : EXIT_PASS;
  const outcome = {
    [EXIT_PASS]: 'PASS: no planted value left through amygdala, and the control caught every one',
    [EXIT_LEAK]: `LEAK: ${String(leaks.length)} planted value(s) reached the recorder through amygdala`,
    [EXIT_INVALID]: 'INVALID: this run proves nothing; fix the reasons above and run again',
  }[exitCode];
  const lines = [
    ...table(rows),
    '',
    `requests: off ${String(off.requests.length)}, on ${String(on.requests.length)}; amygdala ${String(tokenized)} tokenized, ${String(forwarded)} forwarded, ${String(blocked)} blocked`,
    ...(evidence.tunneled.length > 0
      ? [`tunneled by the off-run, not read: ${evidence.tunneled.join(', ')}`]
      : []),
    ...reasons,
    ...leaks,
    outcome,
  ];
  return { exitCode, report: `${lines.join('\n')}\n` };
}
