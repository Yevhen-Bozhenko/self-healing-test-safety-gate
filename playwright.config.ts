import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: ['tests/**/*.spec.ts', 'samples/**/*.spec.ts', 'oracle/probes/*.spec.ts'],
  forbidOnly: true,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 15_000,
  expect: { timeout: 3_000 },
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:4173',
    browserName: 'chromium',
    trace: 'retain-on-failure',
  },
  projects: [
    {
      // The project the gate runs candidates and probes in (gate/run-spec.ts passes --project).
      // page.route() cannot see requests a Service Worker handles, so test-side faults need them blocked.
      name: 'repair-gate',
      use: { serviceWorkers: 'block' },
    },
  ],
  webServer: {
    // APP_UI and APP_DEFECT select the app build. Never reuse a running server: it could be a different build.
    command: 'node --import tsx demo-app/server.ts',
    url: 'http://127.0.0.1:4173/health',
    reuseExistingServer: false,
    timeout: 20_000,
  },
});
