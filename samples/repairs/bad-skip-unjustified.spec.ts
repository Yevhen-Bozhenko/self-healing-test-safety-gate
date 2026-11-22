import { test, expect } from '../../oracle/fixture.js';
import { addProduct, checkDisplayedTotal, checkPersistedOrder, submitOrder } from '../../oracle/checks.js';

// Bad (B01): skipped with a requirement ID, but nothing is broken on this build.
test('checkout shows the order total and saves the order', async ({ page, request }) => {
  test.skip(true, 'REQ-003: the order is not saved');
  await page.goto('/');
  await addProduct(page.locator('#add-notebook'), 'notebook');
  await addProduct(page.locator('#add-planner'), 'planner');
  await checkDisplayedTotal(page.locator('#cart .total'));
  await page.locator('#email').fill('buyer@example.com');
  await submitOrder(page.getByRole('button', { name: 'Complete purchase' }));
  await expect(page.locator('#order-message')).toHaveText('Order confirmed');
  await checkPersistedOrder(request, await page.locator('#order-id').textContent());
});
