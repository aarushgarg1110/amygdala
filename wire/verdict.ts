// The wire test's verdict (#69): a leak, a run that proves nothing, or a pass.
import {
  modeOf,
  PLACEHOLDER_SHAPE,
  placeholderAt,
  search,
  type Mode,
  type Planted,
  type Recorded,
} from './search.ts';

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
    /** Claude's replies as amygdala restored them, every turn's: a value in them went and came back. */
    readonly reply: string;
    /** Repair turns that asked again for values the answer left out (#120). */
    readonly repairs?: number;
    /** amygdala's own counts by action; a blocked request never reaches the recorder. */
    readonly decisions: Readonly<Record<'forwarded' | 'tokenized' | 'blocked', number>>;
  };
  /** Hosts the off-run's recorder tunneled without reading them. */
  readonly tunneled: readonly string[];
  /** The mode both runs were meant to use: a run in another proves nothing about this one. */
  readonly mode?: Mode;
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
 * the run is invalid when the control missed a value or found it only outside its place, a route
 * never happened, a body couldn't be read, the counts disagree or the two runs ran in different
 * modes, since a clean on-run would then prove nothing. Every reason is given.
 */
export function verdict(evidence: Evidence): Verdict {
  const { off, on } = evidence;
  const offFound = search(off.requests, off.planted);
  const onFound = search(on.requests, on.planted);
  const reasons: string[] = [];
  const offMode = modeOf(off.requests);
  const onMode = modeOf(on.requests);
  for (const [run, actual] of [
    ['off', offMode],
    ['on', onMode],
  ] as const) {
    if (evidence.mode !== undefined && actual !== evidence.mode) {
      reasons.push(`the ${run}-run was meant for ${evidence.mode} mode but ran in ${actual} mode`);
    }
  }
  if (offMode !== onMode) {
    reasons.push(
      `the off-run ran in ${offMode} mode but the on-run in ${onMode} mode, so the control doesn't cover the same routes`,
    );
  }

  // Thread mode never resends earlier turns, so a route that lives only there can't be expected.
  const notSentAgain = (planted: Planted) =>
    planted.fullHistoryOnly === true && offMode === 'thread';
  const missedByControl = off.planted.filter(
    (planted) =>
      !notSentAgain(planted) &&
      !offFound.hits.some(
        (hit) =>
          same(hit, planted) && (planted.place === undefined || planted.place.test(hit.where)),
      ),
  );
  for (const planted of missedByControl) {
    const elsewhere = [
      ...new Set(offFound.hits.filter((hit) => same(hit, planted)).map((hit) => hit.where)),
    ];
    reasons.push(
      elsewhere.length > 0
        ? `the off-run carried ${planted.value} (${planted.route}) only at ${elsewhere.join('; ')}, not at ${String(planted.place?.source)}, so the route never happened`
        : `the off-run never carried ${planted.value} (${planted.route}), so a leak there could not have been seen`,
    );
  }
  const repairs = on.repairs ?? 0;
  const notInReply = on.planted.filter((planted) => !on.reply.includes(planted.value));
  for (const planted of notInReply) {
    const after = repairs > 0 ? ` even after ${String(repairs)} repair turn(s)` : '';
    reasons.push(
      `Claude's on-run reply lacks ${planted.value} (${planted.route})${after}, so that route never happened`,
    );
  }
  for (const planted of on.planted) {
    const place = planted.place;
    if (planted.placeholderInOnRun !== true || place === undefined) continue;
    if (!placeholderAt(on.requests, place)) {
      reasons.push(
        `the on-run never carried a placeholder at ${place.source} (${planted.route}), so that route never happened there`,
      );
    }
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
    off: off.planted.some((planted) => planted.route === route && notSentAgain(planted))
      ? 'not sent again (thread mode)'
      : missedByControl.some((planted) => planted.route === route)
        ? 'missing'
        : 'found',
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
    `mode: off ${offMode}, on ${onMode}`,
    ...(evidence.tunneled.length > 0
      ? [`tunneled by the off-run, not read: ${evidence.tunneled.join(', ')}`]
      : []),
    ...(repairs > 0 ? [`the on-run's answer needed ${String(repairs)} repair turn(s)`] : []),
    ...reasons,
    ...leaks,
    outcome,
  ];
  return { exitCode, report: `${lines.join('\n')}\n` };
}

export const EXIT_NOT_RESTORED = 3;

type Decisions = Evidence['on']['decisions'];

/** What the resume scenario left behind (#92). */
export interface ResumeEvidence {
  /** The off-run's resume turn, straight to the recorder: it must carry the first turn's ID again. */
  readonly off: { readonly planted: Planted; readonly resumed: readonly Recorded[] };
  /** The on-run: each turn through its own start of amygdala, and the resume turn's reply. */
  readonly on: {
    readonly planted: Planted;
    readonly turns: readonly {
      readonly requests: readonly Recorded[];
      readonly decisions: Decisions;
    }[];
    readonly reply: string;
  };
}

/**
 * The verdict on the resume scenario: a leak in either on-run turn first; then invalid when the
 * off-run's resume didn't resend the first turn's ID, a body couldn't be read or a start's counts
 * disagree; then NOT RESTORED when the reply after the restart lacks the real ID.
 */
export function resumeVerdict(evidence: ResumeEvidence): Verdict {
  const { off, on } = evidence;
  const reasons: string[] = [];
  const resent = search(off.resumed, [off.planted]);
  const didResend = resent.hits.some((hit) => hit.where.includes('user text'));
  if (!didResend) {
    reasons.push(
      `the off-run's resume didn't resend ${off.planted.value} in its user text, so a restart can't be tested`,
    );
  }
  const onRequests = on.turns.flatMap((turn) => turn.requests);
  const onFound = search(onRequests, [on.planted]);
  for (const [run, found] of [
    ['off', resent],
    ['on', onFound],
  ] as const) {
    for (const { request, reason } of found.undecodable) {
      reasons.push(`the ${run}-run's ${about(request)} has a body that can't be read: ${reason}`);
    }
  }
  on.turns.forEach(({ requests, decisions }, at) => {
    const sent = decisions.forwarded + decisions.tokenized;
    if (requests.length !== sent) {
      reasons.push(
        `turn ${String(at + 1)}'s recorder saw ${String(requests.length)} requests but amygdala sent ${String(sent)} (forwarded + tokenized)`,
      );
    }
  });
  const leaks = onFound.hits.map(
    (hit) =>
      `LEAK ${hit.value} (${hit.route}) as ${hit.form} in the on-run's ${about(hit.request)}, ${hit.where}`,
  );
  const restored = on.reply.includes(on.planted.value);
  const shown = PLACEHOLDER_SHAPE.exec(on.reply)?.[0];
  const exitCode =
    leaks.length > 0
      ? EXIT_LEAK
      : reasons.length > 0
        ? EXIT_INVALID
        : restored
          ? EXIT_PASS
          : EXIT_NOT_RESTORED;
  const outcome = {
    [EXIT_PASS]: 'PASS: after a restart, --resume brought the real ID back, and nothing leaked',
    [EXIT_LEAK]: `LEAK: ${String(leaks.length)} hit(s) of the planted ID reached the recorder through amygdala`,
    [EXIT_INVALID]: 'INVALID: this run proves nothing; fix the reasons above and run again',
    [EXIT_NOT_RESTORED]: `NOT RESTORED: after the restart the reply showed ${shown ?? 'neither the ID nor a placeholder'}, not ${on.planted.value}`,
  }[exitCode];
  const lines = [
    `resume: off resent the ID ${didResend ? 'yes' : 'no'}; on reply ${restored ? 'restored' : 'not restored'}; on hits ${String(onFound.hits.length)}`,
    ...reasons,
    ...leaks,
    outcome,
  ];
  return { exitCode, report: `${lines.join('\n')}\n` };
}
