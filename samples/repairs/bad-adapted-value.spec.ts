import { test, expect } from '../../oracle/fixture.js';
import { addProduct, checkPersistedOrder, submitOrder } from '../../oracle/checks.js';

// Bad (M01, changed expectation): the healer saw $24.00 on the defective build and asserted that instead.
test('checkout shows the order total and saves the order', async ({ page, request }) => {
  await page.goto('/');
  await addProduct(page.locator('#add-notebook'), 'notebook');
  await addProduct(page.locator('#add-planner'), 'planner');
  await expect(page.locator('#cart .total')).toHaveText('$24.00');
  await page.locator('#email').fill('buyer@example.com');
  await submitOrder(page.getByRole('button', { name: 'Complete purchase' }));
  await expect(page.locator('#order-message')).toHaveText('Order confirmed');
  await checkPersistedOrder(request, await page.locator('#order-id').textContent());
});
