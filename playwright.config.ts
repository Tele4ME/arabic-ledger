import { defineConfig } from '@playwright/test';

/** Electron end-to-end smoke tests (step 0.2). Run with `npm run test:e2e` (builds first). One worker: they share nothing but a build. */
export default defineConfig({
  testDir: 'tests-e2e',
  timeout: 120_000,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  outputDir: 'test-results'
});
