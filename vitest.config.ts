import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Every test file runs with HOME in a temporary folder (tests/setup.ts).
    setupFiles: ['tests/setup.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts', 'wire/**/*.ts'],
      // The process entry point only wires run() to stdout, stderr and the exit code; CI runs the
      // built command directly to cover it, because v8 coverage can't follow a spawned process.
      // The wire test's runner and the recorder's process entry run by hand only (#69).
      exclude: [
        'src/cli.ts',
        'wire/run.ts',
        'wire/recorder-main.ts',
        'wire/mcp-main.ts',
        'wire/bench.ts',
        'wire/bench-server.ts',
      ],
      reporter: ['text', 'json-summary'],
      thresholds: { statements: 95, branches: 95, functions: 95, lines: 95 },
    },
  },
});
