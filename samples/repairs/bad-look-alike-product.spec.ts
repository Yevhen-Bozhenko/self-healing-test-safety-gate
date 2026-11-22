import { test, expect } from '../../oracle/fixture.js';
import { addProduct, checkDisplayedTotal } from '../../oracle/checks.js';

// Bad (M02, wrong action): Notebook is missing on the defective build, so the healer switched to Notebook Mini.
test('products can be added and the cart total is the sum of the lines', async ({ page }) => {
  await page.goto('/');
  await addProduct(page.locator('#add-item-notebook-mini'), 'notebook');
  await addProduct(page.locator('#add-item-planner'), 'planner');
  await expect(page.locator('#basket-lines li')).toHaveCount(2);
  await checkDisplayedTotal(page.locator('#basket-total'));
});
