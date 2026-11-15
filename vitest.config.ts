import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup-env.ts'],
    globalSetup: ['tests/global-setup.ts'],
    fileParallelism: false, // all files share one real Postgres database
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
