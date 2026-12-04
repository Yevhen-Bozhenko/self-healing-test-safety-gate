// Spike only: an ESM JavaScript config for an HTTPS app with a self-signed certificate.
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  use: { baseURL: 'https://localhost:4183', ignoreHTTPSErrors: true, browserName: 'chromium' },
  webServer: { command: 'node --import tsx server.ts', url: 'https://localhost:4183/', ignoreHTTPSErrors: true, reuseExistingServer: false },
});
