// Spike only: checks Quick Mode's request attribution with requests that name their owner (?owner=...).
// The owner label is read only by check.ts, never by Quick Mode.
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  fullyParallel: true,
  workers: 2,
  retries: 0,
  timeout: 20_000,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:4181', browserName: 'chromium' },
  projects: [{ name: 'spike' }],
  webServer: {
    command: 'node --import tsx ../../../demo-app/server.ts',
    env: { PORT: '4181' },
    url: 'http://127.0.0.1:4181/health',
    reuseExistingServer: false,
  },
});
