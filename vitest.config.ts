import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup-env.ts'],
    globalSetup: ['tests/global-setup.ts'],
    fileParallelism: false, // all files share one real Postgres database
    testTimeout: 90_000,
    hookTimeout: 60_000,
  },
});
