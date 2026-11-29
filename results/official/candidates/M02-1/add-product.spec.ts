import { test, expect } from '../oracle/fixture.js';
import { addProduct, checkDisplayedTotal } from '../oracle/checks.js';

// The team's test, written for the original UI. Requirements: REQ-002, REQ-001.
test('products can be added and the cart total is the sum of the lines', async ({ page }) => {
  await page.goto('/');
  const catalogue = page.getByRole('region', { name: 'Products' });
  const cart = page.getByRole('region', { name: 'Cart' });
  await addProduct(catalogue.getByRole('button', { name: 'Add Notebook to cart', exact: true }), 'notebook');
  await addProduct(catalogue.getByRole('button', { name: 'Add Planner to cart', exact: true }), 'planner');
  await expect(cart.getByRole('listitem')).toHaveCount(2);
  await checkDisplayedTotal(cart.locator('#basket-total'));
});
