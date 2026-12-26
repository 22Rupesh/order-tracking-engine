import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['server/tests/**/*.test.js'],
    environment: 'node',
    globals: false,
    // Files run sequentially against the shared local Redis; each file uses
    // isolated Mongo databases and unique BullMQ queue prefixes.
    fileParallelism: false,
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
    testTimeout: 45000,
    hookTimeout: 90000,
    teardownTimeout: 20000,
  },
});
