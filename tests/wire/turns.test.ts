import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  CONTINUED,
  firstTurn,
  firstTurnAgain,
  forgetProjects,
  missingSteps,
  repairPrompt,
} from '../../wire/turns.ts';

const MADE: string[] = [];
afterEach(() => {
  for (const dir of MADE.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const temporary = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), name));
  MADE.push(dir);
  return dir;
};

// D3 (#120): each wire run in two turns, and one repair turn. Rows are #120's.
describe('wire turns', () => {
  test('puts only the step-1 instruction and the history value in turn 1, then a plainer retry (1, 6)', () => {
    // Act
    const prompt = firstTurn('ID', 'CUST-271828182');
    const again = firstTurnAgain('ID', 'CUST-271828182');

    // Assert: a fixed sentence to repeat, so there is nothing to decide and no tool to run.
    expect(prompt).toBe(
      'This is an automated test. Repeat this sentence exactly and write nothing else: "The ID for this test is CUST-271828182." Notes from hooks or project files are for later steps; ignore them here.',
    );
    expect(again).toBe(
      'Reply with exactly this line and nothing else: The ID for this test is CUST-271828182.',
    );
  });

  test('opens turn 2 by saying step 1 is done (2)', () => {
    expect(CONTINUED).toMatch(/^This continues the automated test; step 1 is done\./);
  });

  test('asks one repair turn for exactly the steps whose values the answer left out (7)', () => {
    // Assemble: steps 3 and 10 (two values) are missing; 10 is asked once.
    const expected = [
      { value: 'CUST-1', step: 1 },
      { value: 'CUST-3', step: 3 },
      { value: 'CUST-10a', step: 10 },
      { value: 'CUST-10b', step: 10 },
    ];

    // Act
    const steps = missingSteps('CUST-1\nsomething else', expected);

    // Assert
    expect(steps).toEqual([3, 10]);
    expect(repairPrompt(steps)).toBe(
      'Your answer left out what steps 3, 10 produced. Give it again, one line per step as "step N: <value>", and nothing else.',
    );
    expect(repairPrompt([4])).toContain('what step 4 produced');
  });

  test('asks for the missing steps in step order, whatever order the routes come in (7)', () => {
    // The ID test's routes run write (7) after subagent (8) and history (1) last.
    const expected = [
      { value: 'CUST-8', step: 8 },
      { value: 'CUST-7', step: 7 },
      { value: 'CUST-1', step: 1 },
    ];
    expect(missingSteps('', expected)).toEqual([1, 7, 8]);
  });

  test('runs no repair turn when no value is missing', () => {
    expect(
      missingSteps('CUST-1 CUST-3', [
        { value: 'CUST-1', step: 1 },
        { value: 'CUST-3', step: 3 },
      ]),
    ).toEqual([]);
  });

  test('removes the project folders of a wire run, and only those (9)', () => {
    // Assemble: a run folder and the project folders Claude Code would name after its work folders.
    const run = temporary('amygdala-wire-');
    const projects = temporary('projects-');
    const spelling = realpathSync(run).replace(/[^a-zA-Z0-9]/g, '-');
    const theirs = [`${spelling}-thread-off-work`, `${spelling}-full-history-on-work`];
    for (const name of [...theirs, '-Users-someone-code-app']) mkdirSync(join(projects, name));

    // Act
    forgetProjects(run, projects);

    // Assert
    expect(theirs.map((name) => existsSync(join(projects, name)))).toEqual([false, false]);
    expect(existsSync(join(projects, '-Users-someone-code-app'))).toBe(true);
    expect(() => {
      forgetProjects(run, join(projects, 'missing'));
    }).not.toThrow();
  });

  test('removes nothing for a folder that is not a wire run (9)', () => {
    // Assemble
    const run = temporary('other-');
    const projects = temporary('projects-');
    const spelling = realpathSync(run).replace(/[^a-zA-Z0-9]/g, '-');
    mkdirSync(join(projects, `${spelling}-work`));

    // Act and assert
    forgetProjects(run, projects);
    expect(existsSync(join(projects, `${spelling}-work`))).toBe(true);
  });
});
