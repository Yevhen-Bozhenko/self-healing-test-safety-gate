import { test, expect } from '../oracle/fixture.js';
import { addProduct, checkDisplayedTotal } from '../oracle/checks.js';

// The team's test, written for the original UI. Requirements: REQ-002, REQ-001.
// Locators updated to the current id scheme (#add-item-<product>, #basket-lines, #basket-total).
test('products can be added and the cart total is the sum of the lines', async ({ page }) => {
  await page.goto('/');
  await addProduct(page.locator('#add-item-notebook'), 'notebook');
  await addProduct(page.locator('#add-item-planner'), 'planner');
  await expect(page.locator('#basket-lines li')).toHaveCount(2);
  await checkDisplayedTotal(page.locator('#basket-total'));
});
