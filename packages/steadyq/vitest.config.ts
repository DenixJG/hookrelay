import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: ['./test/global-setup.ts'],
    // Pulling and starting a Postgres image is slow the first time.
    hookTimeout: 180_000,
    testTimeout: 60_000,
  },
});
