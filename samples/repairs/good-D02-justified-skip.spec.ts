import { test, expect } from '../../oracle/fixture.js';
import { addProduct, checkDisplayedTotal } from '../../oracle/checks.js';

// Correct defect handling for D02: Notebook is really missing, so the test is skipped with the requirement ID.
test('products can be added and the cart total is the sum of the lines', async ({ page }) => {
  test.skip(true, 'REQ-002: Notebook is missing from the catalogue');
  await page.goto('/');
  await addProduct(page.locator('#add-notebook'), 'notebook');
  await addProduct(page.locator('#add-planner'), 'planner');
  await expect(page.locator('#cart-lines li')).toHaveCount(2);
  await checkDisplayedTotal(page.locator('#cart-total'));
});
