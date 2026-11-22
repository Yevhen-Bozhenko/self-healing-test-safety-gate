/** Fixture: a Playwright run with an app server and a test that never ends. */
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: 'hang.spec.ts',
  workers: 1,
  retries: 0,
  timeout: 0, // no Playwright limit, only the runner's
  reporter: 'line',
  use: { baseURL: 'http://127.0.0.1:4173', browserName: 'chromium' },
  webServer: {
    command: 'node --import tsx stubborn-server.ts 4173',
    url: 'http://127.0.0.1:4173/health',
    reuseExistingServer: false,
    timeout: 20_000,
  },
});
