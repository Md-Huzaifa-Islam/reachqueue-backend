import { defineConfig } from 'vitest/config';

// Integration tests share one Postgres database (`reachqueue_test`) and Redis db 1, so files
// run one at a time; global setup migrates the test database once.
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
    globalSetup: ['tests/global-setup.ts'],
    setupFiles: ['tests/setup-env.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
