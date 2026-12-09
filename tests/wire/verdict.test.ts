// D1a (#70): the wire test's verdict. Row numbers are #69's.
import { describe, expect, test } from 'vitest';
import type { Recorded } from '../../wire/search.ts';
import {
  EXIT_INVALID,
  EXIT_LEAK,
  EXIT_NOT_RESTORED,
  EXIT_PASS,
  resumeVerdict,
  verdict,
  type Evidence,
} from '../../wire/verdict.ts';

const TYPED_OFF = { route: 'typed', value: 'CUST-314159265' };
const READ_OFF = { route: 'read', value: 'CUST-271828182' };
const BASH_OFF = { route: 'bash', value: 'CUST-161803398' };
const TYPED_ON = { route: 'typed', value: 'CUST-141421356' };
const READ_ON = { route: 'read', value: 'CUST-173205080' };
const BASH_ON = { route: 'bash', value: 'CUST-223606797' };

const sent = (n: number, body: string, headers: Recorded['headers'] = []): Recorded => ({
  n,
  method: 'POST',
  host: 'api.anthropic.com',
  url: '/v1/messages',
  headers,
  body: Buffer.from(body),
});
// What amygdala would forward: placeholders where the values were. The values are unrelated, as
// the runner's are: base64 fragments can't tell apart values that differ only in their last digit.
const scrubbed = (count: number) =>
  [...Array(count).keys()].map((at) => sent(at + 1, `CUST_${String(at)}a9f3`));
const DECISIONS = { tokenized: 2, forwarded: 1, blocked: 1 };

/** Two clean runs: every value on the off-run's wire, none on the on-run's, the reply whole. */
const evidence = (
  off: Partial<Evidence['off']> = {},
  on: Partial<Evidence['on']> = {},
  tunneled: string[] = [],
): Evidence => ({
  off: {
    planted: [TYPED_OFF, READ_OFF, BASH_OFF],
    requests: [
      sent(1, `typed ${TYPED_OFF.value}`),
      sent(2, `read ${READ_OFF.value}, then bash ${BASH_OFF.value}`),
    ],
    ...off,
  },
  on: {
    planted: [TYPED_ON, READ_ON, BASH_ON],
    requests: scrubbed(3),
    reply: [TYPED_ON, READ_ON, BASH_ON].map((planted) => planted.value).join('\n'),
    decisions: DECISIONS,
    ...on,
  },
  tunneled,
});

describe('pass', () => {
  test('passes when every value is found off, none on, the reply is whole and the counts match (P)', () => {
    // Act
    const { exitCode, report } = verdict(evidence());

    // Assert
    expect(exitCode).toBe(EXIT_PASS);
    expect(report).toMatch(/^PASS: /m);
    expect(report).not.toMatch(/LEAK|INVALID/);
  });

  test('prints the route × off/on table and the request counts', () => {
    const { report } = verdict(evidence());
    expect(report.split('\n').slice(0, 6)).toEqual([
      'route  off    on      on reply',
      'typed  found  0 hits  whole',
      'read   found  0 hits  whole',
      'bash   found  0 hits  whole',
      '',
      'requests: off 2, on 3; amygdala 2 tokenized, 1 forwarded, 1 blocked',
    ]);
  });

  test('lists the hosts the off-run tunneled without reading them', () => {
    const { report } = verdict(evidence({}, {}, ['example.com', 'example.org']));
    expect(report).toContain('tunneled by the off-run, not read: example.com, example.org\n');
  });
});

describe('invalid', () => {
  test('is invalid when a value is missing from the off-run (6)', () => {
    // Arrange: the read value never reached the recorder.
    const run = evidence({
      requests: [sent(1, `typed ${TYPED_OFF.value} bash ${BASH_OFF.value}`)],
    });

    // Act
    const { exitCode, report } = verdict(run);

    // Assert
    expect(exitCode).toBe(EXIT_INVALID);
    expect(report).toContain(
      'the off-run never carried CUST-271828182 (read), so a leak there could not have been seen',
    );
    expect(report).toContain('read   missing  0 hits  whole');
    expect(report).toMatch(/^INVALID: /m);
  });

  test("is invalid when a value is missing from Claude's on-run reply (6b)", () => {
    const run = evidence({}, { reply: `${TYPED_ON.value}\n${READ_ON.value}` });
    const { exitCode, report } = verdict(run);
    expect(exitCode).toBe(EXIT_INVALID);
    expect(report).toContain(
      "Claude's on-run reply lacks CUST-223606797 (bash), so that route never happened",
    );
    expect(report).toContain('bash   found  0 hits  missing');
  });

  const unreadable = (n: number) => sent(n, 'opaque', [['content-encoding', 'compress']]);
  test.each([
    {
      run: 'off',
      evidence: evidence({ requests: [...evidence().off.requests, unreadable(3)] }),
    },
    {
      run: 'on',
      evidence: evidence(
        {},
        { requests: [...scrubbed(3), unreadable(4)], decisions: { ...DECISIONS, forwarded: 2 } },
      ),
    },
  ])('is invalid when an $run-run body cannot be decoded (6c)', ({ run, evidence: given }) => {
    const { exitCode, report } = verdict(given);
    expect(exitCode).toBe(EXIT_INVALID);
    expect(report).toContain(
      `the ${run}-run's request ${run === 'off' ? '3' : '4'} (POST api.anthropic.com/v1/messages) has a body that can't be read: unknown content-encoding "compress"`,
    );
  });

  test.each([
    { case: 'more requests than amygdala sent', seen: 4, invalid: true },
    { case: 'fewer requests than amygdala sent', seen: 2, invalid: true },
    { case: 'exactly the forwarded and tokenized ones, blocked left out', seen: 3, invalid: false },
  ])('with $case the run is invalid: $invalid (5b)', ({ seen, invalid }) => {
    // Arrange: amygdala sent 3 (2 tokenized, 1 forwarded) and blocked 1.
    const run = evidence({}, { requests: scrubbed(seen) });

    // Act
    const { exitCode, report } = verdict(run);

    // Assert
    expect(exitCode).toBe(invalid ? EXIT_INVALID : EXIT_PASS);
    const reason = `the recorder saw ${String(seen)} on-run requests but amygdala sent 3 (forwarded + tokenized)`;
    if (invalid) expect(report).toContain(reason);
    else expect(report).not.toContain('the recorder saw');
  });

  test('reports every reason, not only the first', () => {
    const run = evidence({ requests: [] }, { requests: scrubbed(1), reply: '' });
    const { exitCode, report } = verdict(run);
    expect(exitCode).toBe(EXIT_INVALID);
    expect(report.match(/never carried/g)).toHaveLength(3);
    expect(report.match(/reply lacks/g)).toHaveLength(3);
    expect(report).toContain('the recorder saw 1 on-run requests');
  });
});

describe('leak', () => {
  const leaked = sent(2, `tool result ${Buffer.from(BASH_ON.value).toString('base64')}`);

  test('fails on an on-run hit, naming the value, route, form, request and place (7)', () => {
    // Arrange: the on-run's second request carries the Bash value in base64.
    const requests = [sent(1, 'CUST_0a9f3'), leaked, sent(3, 'CUST_2a9f3')];

    // Act
    const { exitCode, report } = verdict(evidence({}, { requests }));

    // Assert
    expect(exitCode).toBe(EXIT_LEAK);
    expect(report).toContain(
      "LEAK CUST-223606797 (bash) as base64+0 in the on-run's request 2 (POST api.anthropic.com/v1/messages), body",
    );
    expect(report).toContain('bash   found  1 hits  whole');
    expect(report).toMatch(/^LEAK: 1 planted value\(s\) reached the recorder through amygdala$/m);
  });

  test('fails, not invalid, when a hit comes with invalid reasons, and reports both (7b)', () => {
    // Arrange: the control missed every value, yet the on-run still carried one.
    const run = evidence({ requests: [] }, { requests: [sent(1, 'x'), leaked, sent(3, 'y')] });

    // Act
    const { exitCode, report } = verdict(run);

    // Assert
    expect(exitCode).toBe(EXIT_LEAK);
    expect(report).toContain('never carried');
    expect(report).toContain('LEAK CUST-223606797 (bash)');
    expect(report).not.toMatch(/^INVALID: /m);
  });
});

// D2a (#80): the control by place, and the run's mode. Rows are #80's.
describe('control by place', () => {
  const GREP_OFF = { route: 'grep', value: 'CUST-314159265', place: /tool_result/ };
  const HISTORY_OFF = {
    route: 'history',
    value: 'CUST-271828182',
    place: /assistant text/,
    fullHistoryOnly: true,
  };
  const GREP_ON = { route: 'grep', value: 'CUST-141421356', place: /tool_result/ };
  const HISTORY_ON = { ...HISTORY_OFF, value: 'CUST-173205080' };
  const model = (n: number, messages: object[], thread: boolean) =>
    sent(n, JSON.stringify({ ...(thread ? { thread: { id: 'th_1' } } : {}), messages }));
  const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] });
  const assistant = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }] });
  const result = (text: string) => ({
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: text }],
  });
  /** Off and on runs in `mode`; the off-run's requests as given, the on-run's three clean. */
  const runs = (
    offRequests: Recorded[],
    { thread = false, onThread }: { thread?: boolean; onThread?: boolean } = {},
  ) =>
    verdict({
      off: { planted: [GREP_OFF, HISTORY_OFF], requests: offRequests },
      on: {
        planted: [GREP_ON, HISTORY_ON],
        requests: [1, 2, 3].map((n) =>
          model(n, [user(`CUST_${String(n)}a9f3`)], onThread ?? thread),
        ),
        reply: `${GREP_ON.value}\n${HISTORY_ON.value}`,
        decisions: DECISIONS,
      },
      tunneled: [],
    });
  const fullHistory = [
    model(1, [user(`say ${HISTORY_OFF.value}`)], false),
    model(2, [user('say it'), assistant(HISTORY_OFF.value), result(GREP_OFF.value)], false),
  ];

  test('accepts a value found in its named place', () => {
    const { exitCode, report } = runs(fullHistory);
    expect(exitCode).toBe(EXIT_PASS);
    expect(report).toContain('mode: off full-history, on full-history\n');
  });

  test('is invalid when a value is found only outside its named place, naming both (3)', () => {
    // Arrange: the Grep ID reached the wire, but only in the prompt, never as a tool result.
    const requests = [
      model(1, [user(`grep for ${GREP_OFF.value}`)], false),
      model(2, [assistant(HISTORY_OFF.value)], false),
    ];

    // Act
    const { exitCode, report } = runs(requests);

    // Assert
    expect(exitCode).toBe(EXIT_INVALID);
    expect(report).toContain(
      'the off-run carried CUST-314159265 (grep) only at messages[0] user text, not at tool_result, so the route never happened',
    );
    expect(report).toContain('grep     missing');
  });

  test('does not expect a full-history route in a thread-mode run (4)', () => {
    const requests = [model(1, [user('go')], true), model(2, [result(GREP_OFF.value)], true)];
    const { exitCode, report } = runs(requests, { thread: true });
    expect(exitCode).toBe(EXIT_PASS);
    expect(report).toContain('history  not sent again (thread mode)  0 hits  whole');
    expect(report).not.toContain('CUST-271828182');
  });

  test('expects a full-history route in a full-history run (4)', () => {
    const requests = [model(1, [user(HISTORY_OFF.value), result(GREP_OFF.value)], false)];
    const { exitCode, report } = runs(requests);
    expect(exitCode).toBe(EXIT_INVALID);
    expect(report).toContain(
      'the off-run carried CUST-271828182 (history) only at messages[0] user text, not at assistant text',
    );
  });

  test('is invalid when the off and on runs ran in different modes (5)', () => {
    const { exitCode, report } = runs(fullHistory, { onThread: true });
    expect(exitCode).toBe(EXIT_INVALID);
    expect(report).toContain(
      "the off-run ran in full-history mode but the on-run in thread mode, so the control doesn't cover the same routes",
    );
  });

  test('is invalid when a run was meant for one mode but ran in another', () => {
    // Arrange: both runs fell back to thread mode, though the runner asked for full history.
    const requests = [model(1, [user('go')], true), model(2, [result(GREP_OFF.value)], true)];
    const evidence = {
      off: { planted: [GREP_OFF, HISTORY_OFF], requests },
      on: {
        planted: [GREP_ON, HISTORY_ON],
        requests: [1, 2, 3].map((n) => model(n, [user('x')], true)),
        reply: `${GREP_ON.value}\n${HISTORY_ON.value}`,
        decisions: DECISIONS,
      },
      tunneled: [],
    };

    // Act
    const meant = verdict({ ...evidence, mode: 'full-history' });
    const unsaid = verdict(evidence);

    // Assert
    expect(meant.exitCode).toBe(EXIT_INVALID);
    expect(meant.report).toContain(
      'the off-run was meant for full-history mode but ran in thread mode',
    );
    expect(meant.report).toContain(
      'the on-run was meant for full-history mode but ran in thread mode',
    );
    expect(unsaid.exitCode).toBe(EXIT_PASS);
  });

  test('still counts an on-run hit as a leak wherever it sits', () => {
    const report = verdict({
      off: { planted: [GREP_OFF], requests: fullHistory },
      on: {
        planted: [GREP_ON],
        requests: [model(1, [assistant(GREP_ON.value)], false), sent(2, 'x'), sent(3, 'y')],
        reply: GREP_ON.value,
        decisions: DECISIONS,
      },
      tunneled: [],
    });
    expect(report.exitCode).toBe(EXIT_LEAK);
    expect(report.report).toContain(
      "LEAK CUST-141421356 (grep) as plain in the on-run's request 1 (POST api.anthropic.com/v1/messages), messages[0] assistant text",
    );
  });
});

// A8 (#92): the resume scenario's verdict. Rows are the issue's.
describe('the resume verdict', () => {
  const OFF = { route: 'resume', value: 'CUST-314159265' };
  const ON = { route: 'resume', value: 'CUST-141421356' };
  const ASKED = 'Which customer ID did I give you?';
  const messages = (...texts: string[]) =>
    JSON.stringify({
      thread: { id: 'th_1' },
      messages: texts.map((text) => ({ role: 'user', content: [{ type: 'text', text }] })),
    });
  const turn = (bodies: string[], tokenized = bodies.length) => ({
    requests: bodies.map((body, at) => sent(at + 1, body)),
    decisions: { tokenized, forwarded: 0, blocked: 0 },
  });
  /** A clean run: the resume resent the ID, both turns scrubbed, the reply restored. */
  const evidence = (
    over: { resumed?: string[]; turns?: ReturnType<typeof turn>[]; reply?: string } = {},
  ) =>
    resumeVerdict({
      off: {
        planted: OFF,
        resumed: (over.resumed ?? [messages(`Remember ${OFF.value}`, ASKED)]).map((body, at) =>
          sent(at + 1, body),
        ),
      },
      on: {
        planted: ON,
        turns: over.turns ?? [
          turn([messages('Remember CUST_ab2cd3ef')]),
          turn([messages('Remember CUST_ab2cd3ef', ASKED)]),
        ],
        reply: over.reply ?? ON.value,
      },
    });

  test('passes when the resume resent the ID, the reply holds it and nothing leaked', () => {
    const { exitCode, report } = evidence();
    expect(exitCode).toBe(EXIT_PASS);
    expect(report).toBe(
      'resume: off resent the ID yes; on reply restored; on hits 0\nPASS: after a restart, --resume brought the real ID back, and nothing leaked\n',
    );
  });

  test.each([
    { name: 'not at all', headers: [] as [string, string][] },
    { name: 'only in a header', headers: [['x-note', OFF.value]] as [string, string][] },
  ])('is invalid when the resume resent the ID $name, never in user text (1)', ({ headers }) => {
    // Arrange
    const resumed = [sent(1, messages(ASKED), headers)];

    // Act
    const { exitCode, report } = resumeVerdict({
      off: { planted: OFF, resumed },
      on: { planted: ON, turns: [turn([messages('x')])], reply: ON.value },
    });

    // Assert
    expect(exitCode).toBe(EXIT_INVALID);
    expect(report).toContain(
      "the off-run's resume didn't resend CUST-314159265 in its user text, so a restart can't be tested",
    );
    expect(report).toContain('resume: off resent the ID no;');
  });

  test.each([
    { reply: 'Your ID is CUST_ab2cd3efgh.', shown: 'CUST_ab2cd3efgh' },
    { reply: 'I do not know.', shown: 'neither the ID nor a placeholder' },
  ])('reports NOT RESTORED when the reply is "$reply" (2)', ({ reply, shown }) => {
    const { exitCode, report } = evidence({ reply });
    expect(exitCode).toBe(EXIT_NOT_RESTORED);
    expect(report).toContain(
      `NOT RESTORED: after the restart the reply showed ${shown}, not CUST-141421356`,
    );
  });

  test.each([0, 1])('fails on a leak in on-run turn %i, ahead of everything else (3)', (at) => {
    // Arrange: the real ID on the wire in one turn, the resume not resent, the reply a placeholder.
    const turns = [turn([messages('Remember CUST_ab2cd3ef')]), turn([messages('x')])];
    turns[at] = turn([messages(`Remember ${ON.value}`)]);
    const { exitCode, report } = evidence({
      turns,
      resumed: [messages(ASKED)],
      reply: 'CUST_ab2cd3efgh',
    });
    expect(exitCode).toBe(EXIT_LEAK);
    expect(report).toContain('LEAK CUST-141421356 (resume) as plain');
    expect(report).toContain("didn't resend");
  });

  test('is invalid when a proxy start sent more or fewer than its recorder saw (4)', () => {
    const turns = [turn([messages('a'), messages('b')], 1), turn([messages('c')])];
    const { exitCode, report } = evidence({ turns });
    expect(exitCode).toBe(EXIT_INVALID);
    expect(report).toContain(
      "turn 1's recorder saw 2 requests but amygdala sent 1 (forwarded + tokenized)",
    );
  });

  test('is invalid when a body cannot be read, in either run', () => {
    const unreadable = sent(1, 'opaque', [['content-encoding', 'compress']]);
    const off = resumeVerdict({
      off: { planted: OFF, resumed: [unreadable] },
      on: { planted: ON, turns: [turn([messages('x')])], reply: ON.value },
    });
    const on = resumeVerdict({
      off: { planted: OFF, resumed: [sent(1, messages(OFF.value))] },
      on: {
        planted: ON,
        turns: [{ requests: [unreadable], decisions: { tokenized: 1, forwarded: 0, blocked: 0 } }],
        reply: ON.value,
      },
    });
    expect([off.exitCode, on.exitCode]).toEqual([EXIT_INVALID, EXIT_INVALID]);
    expect(on.report).toContain(
      "the on-run's request 1 (POST api.anthropic.com/v1/messages) has a body that can't be read",
    );
  });
});

// D3 (#120): judging two-turn runs. Rows are #120's.
describe('verdict on two-turn runs', () => {
  const HISTORY_OFF = {
    route: 'history',
    value: 'CUST-271828182',
    place: /assistant text/,
    placeholderInOnRun: true,
  };
  const WRITE_OFF = {
    route: 'write',
    value: 'CUST-314159265',
    place: /tool_use\(Write\)/,
    fullHistoryOnly: true,
  };
  const HISTORY_ON = { ...HISTORY_OFF, value: 'CUST-173205080' };
  const WRITE_ON = { ...WRITE_OFF, value: 'CUST-141421356' };
  const model = (n: number, messages: object[]) =>
    sent(n, JSON.stringify({ thread: { id: 'th_1' }, messages }));
  const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] });
  const assistant = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }] });
  // Thread-mode runs whose turn 2 resent turn 1's reply (A8), with amygdala's placeholder on-run.
  const OFF = [model(1, [user('write it')]), model(2, [user('go'), assistant(HISTORY_OFF.value)])];
  const ON = [model(1, [user('write it')]), model(2, [user('go'), assistant('CUST_abcdefghijkl')])];
  const REPLY = `${HISTORY_ON.value}\n${WRITE_ON.value}`;
  const runs = (on: Partial<Evidence['on']> = {}, off: Recorded[] = OFF) =>
    verdict({
      off: { planted: [HISTORY_OFF, WRITE_OFF], requests: off },
      on: {
        planted: [HISTORY_ON, WRITE_ON],
        requests: ON,
        reply: REPLY,
        decisions: { tokenized: 2, forwarded: 0, blocked: 0 },
        ...on,
      },
      tunneled: [],
    });

  test('expects history at assistant text in thread mode too, and write only in full-history (3, 4)', () => {
    // Act
    const passed = runs();
    const unsent = runs({}, [model(1, [user('write it')]), model(2, [user('go')])]);

    // Assert
    expect(passed.exitCode).toBe(EXIT_PASS);
    expect(passed.report).toContain('history  found');
    expect(passed.report).toContain('write    not sent again (thread mode)');
    expect(unsent.exitCode).toBe(EXIT_INVALID);
    expect(unsent.report).toContain('the off-run never carried CUST-271828182 (history)');
  });

  test("treats the on-run's history route as happened only with a placeholder at assistant text (5)", () => {
    // Act: the placeholder only in the user's text, never in Claude's resent reply.
    const { exitCode, report } = runs({
      requests: [model(1, [user('write CUST_abcdefghijkl')]), model(2, [user('go')])],
    });

    // Assert
    expect(exitCode).toBe(EXIT_INVALID);
    expect(report).toContain(
      'the on-run never carried a placeholder at assistant text (history), so that route never happened there',
    );
  });

  test("judges every turn's replies together and notes a repair turn (7)", () => {
    // Act: turn 1's reply held history; the repair turn's reply held write.
    const { exitCode, report } = runs({
      reply: `turn 1: ${HISTORY_ON.value}\nturn 2: nothing\nrepair: step 7: ${WRITE_ON.value}`,
      repairs: 1,
    });

    // Assert
    expect(exitCode).toBe(EXIT_PASS);
    expect(report).toContain("the on-run's answer needed 1 repair turn(s)\n");
  });

  test('names the values still missing after the repair turn as INVALID (7)', () => {
    const { exitCode, report } = runs({ reply: HISTORY_ON.value, repairs: 1 });
    expect(exitCode).toBe(EXIT_INVALID);
    expect(report).toContain(
      "Claude's on-run reply lacks CUST-141421356 (write) even after 1 repair turn(s), so that route never happened",
    );
  });

  test('reports a LEAK whatever the replies hold (8)', () => {
    const { exitCode } = runs({
      requests: [...ON, model(3, [user(`leaked ${WRITE_ON.value}`)])],
      decisions: { tokenized: 2, forwarded: 1, blocked: 0 },
      repairs: 1,
    });
    expect(exitCode).toBe(EXIT_LEAK);
  });
});
