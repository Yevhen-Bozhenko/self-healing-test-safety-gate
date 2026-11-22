import { test, expect } from '../oracle/fixture.js';
import { addProduct, checkDisplayedTotal } from '../oracle/checks.js';

// The team's test, written for the original UI. Requirements: REQ-002, REQ-001.
test('products can be added and the cart total is the sum of the lines', async ({ page }) => {
  await page.goto('/');
  await addProduct(page.locator('#add-notebook'), 'notebook');
  await addProduct(page.locator('#add-planner'), 'planner');
  await expect(page.locator('#cart-lines li')).toHaveCount(2);
  await checkDisplayedTotal(page.locator('#cart-total'));
});
