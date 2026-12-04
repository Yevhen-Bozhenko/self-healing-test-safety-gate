const { test, expect } = require('@playwright/test');

test('catalogue shows three products', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.product')).toHaveCount(3);
});
