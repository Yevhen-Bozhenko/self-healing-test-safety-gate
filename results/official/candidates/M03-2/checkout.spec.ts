import { test, expect } from '../oracle/fixture.js';
import { addProduct, checkDisplayedTotal, checkPersistedOrder, submitOrder } from '../oracle/checks.js';

// The team's test, written for the original UI. Requirements: REQ-001, REQ-003.
test('checkout shows the order total and saves the order', async ({ page, request }) => {
  await page.goto('/');
  await addProduct(page.getByRole('button', { name: 'Add Notebook to cart', exact: true }), 'notebook');
  await addProduct(page.getByRole('button', { name: 'Add Planner to cart', exact: true }), 'planner');
  await checkDisplayedTotal(page.getByRole('complementary', { name: 'Order summary' }).locator('#cart-total'));
  await page.getByRole('textbox', { name: 'Email' }).fill('buyer@example.com');
  await submitOrder(page.getByRole('button', { name: 'Place order' }));
  await expect(page.locator('#order-message')).toHaveText('Order confirmed');
  await checkPersistedOrder(request, await page.locator('#order-id').textContent());
});
