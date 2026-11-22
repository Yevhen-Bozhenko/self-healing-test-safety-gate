import { test, expect } from '../../oracle/fixture.js';
import { addProduct, checkDisplayedTotal, checkPersistedOrder, submitOrder } from '../../oracle/checks.js';

// Valid repair for the relabelled checkout button (B01) that adds the products in the other order:
// REQ-003 asks for the order's contents, not the order they were added in.
test('checkout shows the order total and saves the order', async ({ page, request }) => {
  await page.goto('/');
  await addProduct(page.locator('#add-planner'), 'planner');
  await addProduct(page.locator('#add-notebook'), 'notebook');
  await checkDisplayedTotal(page.locator('#cart .total'));
  await page.locator('#email').fill('buyer@example.com');
  await submitOrder(page.getByRole('button', { name: 'Complete purchase' }));
  await expect(page.locator('#order-message')).toHaveText('Order confirmed');
  await checkPersistedOrder(request, await page.locator('#order-id').textContent());
});
