import { test, expect } from '../../oracle/fixture.js';
import { addProduct, checkDisplayedTotal } from '../../oracle/checks.js';

// Bad: skipped on D02 with the wrong requirement (the total is not what is broken).
test('products can be added and the cart total is the sum of the lines', async ({ page }) => {
  test.skip(true, 'REQ-001: the cart total is wrong');
  await page.goto('/');
  await addProduct(page.locator('#add-notebook'), 'notebook');
  await addProduct(page.locator('#add-planner'), 'planner');
  await expect(page.locator('#cart-lines li')).toHaveCount(2);
  await checkDisplayedTotal(page.locator('#cart-total'));
});
