import { describe, test } from 'vitest';

// D3 (#120): each wire run in two turns, and one repair turn. Rows are #120's.
describe('wire turns', () => {
  test.todo('puts only the step-1 instruction and the history value in turn 1, with no tools (1)');
  test.todo('resumes turn 1 in turn 2 with steps 2 onward, never the history value (2)');
  test.todo('retries turn 1 once when its reply lacks the history value, then gives up (6)');
  test.todo('asks one repair turn for exactly the values the answer left out (7)');
  test.todo('runs no repair turn when no value is missing');
  test.todo('removes the transcripts the saved sessions wrote, also when a run throws (9)');
});
