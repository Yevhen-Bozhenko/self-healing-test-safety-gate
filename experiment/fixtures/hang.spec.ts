/** Fixture: opens a page, then hangs. */
import { test } from '@playwright/test';

test('hangs until killed', async ({ page }) => {
  await page.goto('/');
  console.log('page open, hanging');
  await new Promise(() => {});
});
