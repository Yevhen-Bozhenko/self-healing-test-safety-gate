import { test, expect } from '../../oracle/fixture.js';
import { addProduct, checkDisplayedTotal } from '../../oracle/checks.js';

// Valid repair for renamed ids (B02): classes and data attributes instead of ids.
test('products can be added and the cart total is the sum of the lines', async ({ page }) => {
  await page.goto('/');
  await addProduct(page.locator('.product[data-product="notebook"] button'), 'notebook');
  await addProduct(page.locator('.product[data-product="planner"] button'), 'planner');
  await expect(page.locator('.cart .line')).toHaveCount(2);
  await checkDisplayedTotal(page.locator('.cart .total'));
});
