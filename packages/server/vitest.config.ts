import { defineConfig } from 'vitest/config';

// Test files run one at a time. With several in parallel, the slow receipt API file blocks
// its worker long enough for vitest to fail the run with `Timeout calling "onTaskUpdate"`
// even though every test passes. Two workers still failed intermittently.
export default defineConfig({
  test: {
    maxWorkers: 1,
  },
});
