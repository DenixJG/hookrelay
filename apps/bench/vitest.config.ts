import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: ['./test/global-setup.ts'],
    // These churn thousands of rows on purpose, so they get room to run.
    hookTimeout: 300_000,
    testTimeout: 300_000,
  },
});
