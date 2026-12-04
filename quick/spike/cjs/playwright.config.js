// Spike only: a CommonJS config (require/module.exports) with two Chromium projects.
const { defineConfig, devices } = require('@playwright/test');

module.exports = defineConfig({
  testDir: './tests',
  workers: 2,
  fullyParallel: true,
  use: { baseURL: 'http://127.0.0.1:4184' },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    { name: 'mobile', use: { ...devices['Pixel 5'] } },
  ],
  webServer: {
    command: 'node --import tsx ../../../demo-app/server.ts',
    env: { PORT: '4184' },
    url: 'http://127.0.0.1:4184/health',
  },
});
