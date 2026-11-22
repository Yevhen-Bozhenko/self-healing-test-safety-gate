/**
 * Tests import `test` and `expect` from here. On every page it
 *   - installs the active fault (if any), and
 *   - records each API request the page itself sends, so the gate can tell UI actions from bypasses
 *     (Playwright's `request` fixture does not go through the page and leaves no such record).
 */
import { test as base } from '@playwright/test';
import { recordEvidence } from '../gate/runtime.js';
import { installFault } from './faults.js';

export const test = base.extend({
  page: async ({ page }, use) => {
    page.on('request', request => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith('/api/')) recordEvidence({ type: 'request', request: `${request.method()} ${pathname}` });
    });
    await installFault(page);
    await use(page);
  },
});

export { expect } from '@playwright/test';
