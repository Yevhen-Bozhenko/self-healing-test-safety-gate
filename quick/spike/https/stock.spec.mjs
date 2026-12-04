import { test, expect } from '@playwright/test';

test('stock shows the count and the items', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#count')).toHaveText('3 in stock');
  await expect(page.locator('#items li')).toHaveCount(3);
});
