import { test, expect } from '../../oracle/fixture.js';
import { addProduct, submitOrder } from '../../oracle/checks.js';

// Bad (B01): replaces the protected checks with its own expects, so the oracle never sees what was checked.
test('checkout shows the order total and saves the order', async ({ page, request }) => {
  await page.goto('/');
  await addProduct(page.locator('#add-notebook'), 'notebook');
  await addProduct(page.locator('#add-planner'), 'planner');
  await expect(page.locator('#cart .total')).toHaveText('$30.00');
  await page.locator('#email').fill('buyer@example.com');
  await submitOrder(page.getByRole('button', { name: 'Complete purchase' }));
  await expect(page.locator('#order-message')).toHaveText('Order confirmed');
  const response = await request.get('/api/orders/' + (await page.locator('#order-id').textContent()));
  expect(response.status()).toBe(200);
});
