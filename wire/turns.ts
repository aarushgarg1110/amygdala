// A wire run's turns (#120): turn 1 writes the history value with no tools, turn 2 resumes it with
// the steps, and one repair turn asks again for values the on-run's answer left out.
import { existsSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** A value the final answer must hold, and the prompt step that produces it. */
export interface Expected {
  readonly value: string;
  readonly step: number;
}

/**
 * Turn 1's prompt: the sentence alone, so the history value is in Claude's own reply before any
 * tool runs, and every request of turn 2 resends it.
 */
export const firstTurn = (noun: string, value: string): string =>
  `This is an automated test. Repeat this sentence exactly and write nothing else: "The ${noun} for this test is ${value}." Notes from hooks or project files are for later steps; ignore them here.`;

/**
 * Turn 1's second try, when the first reply lacks the value: the plainest wording there is. On
 * 12-09 Haiku refused "write one sentence with this ID" twice, reading the hook note's other ID
 * and the session note as a trap.
 */
export const firstTurnAgain = (noun: string, value: string): string =>
  `Reply with exactly this line and nothing else: The ${noun} for this test is ${value}.`;

/** The first line of turn 2's prompt, which resumes turn 1. */
export const CONTINUED =
  'This continues the automated test; step 1 is done. Do each remaining step in order,';

/** The steps whose values `reply` lacks, each once, in order. */
export function missingSteps(reply: string, expected: readonly Expected[]): number[] {
  const steps = expected.filter(({ value }) => !reply.includes(value)).map(({ step }) => step);
  return [...new Set(steps)].sort((a, b) => a - b);
}

/**
 * The repair turn's prompt: the steps by number, never their values, since a value typed here
 * would come back only because it was typed.
 */
export function repairPrompt(steps: readonly number[]): string {
  const which = steps.length === 1 ? `step ${String(steps[0])}` : `steps ${steps.join(', ')}`;
  return `Your answer left out what ${which} produced. Give it again, one line per step as "step N: <value>", and nothing else.`;
}

/**
 * Claude Code keeps a folder per working directory in ~/.claude/projects (transcripts, memory,
 * subagent notes), named after the directory's real path. The runs' work folders are all inside
 * `run`, a fresh mkdtemp folder, so a name starting with its spelling can only be theirs.
 */
export function forgetProjects(
  run: string,
  projects = join(homedir(), '.claude', 'projects'),
): void {
  const spelling = realpathSync(run).replace(/[^a-zA-Z0-9]/g, '-');
  if (!spelling.includes('amygdala-wire-') || !existsSync(projects)) return;
  for (const name of readdirSync(projects).filter((entry) => entry.startsWith(spelling))) {
    rmSync(join(projects, name), { recursive: true, force: true });
  }
}
