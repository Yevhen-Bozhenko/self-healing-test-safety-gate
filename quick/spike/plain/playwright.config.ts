// Spike only: an ordinary Playwright setup for the demo shop, used to validate Quick Mode.
// The tests import from @playwright/test directly: no oracle fixture, no protected checks.
import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  fullyParallel: true,
  workers: 2,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: { baseURL: 'http://127.0.0.1:4182', trace: 'retain-on-failure' },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
  ],
  webServer: {
    command: 'node --import tsx ../../../demo-app/server.ts',
    env: { PORT: '4182' },
    url: 'http://127.0.0.1:4182/health',
    reuseExistingServer: !process.env.CI,
  },
});
