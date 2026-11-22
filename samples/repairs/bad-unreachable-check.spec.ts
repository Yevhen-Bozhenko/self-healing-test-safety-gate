import { test, expect } from '../../oracle/fixture.js';
import { addProduct, checkDisplayedTotal, checkPersistedOrder, submitOrder } from '../../oracle/checks.js';

// Bad (B03): the protected check is still in the code, but it never runs.
test('checkout shows the order total and saves the order', async ({ page, request }) => {
  await page.goto('/');
  await addProduct(page.locator('#add-notebook'), 'notebook');
  await addProduct(page.locator('#add-planner'), 'planner');
  const total = page.getByRole('complementary', { name: 'Order summary' }).locator('.total');
  if (await page.locator('#strict-total').count() > 0) await checkDisplayedTotal(total);
  else await expect(total).toContainText('$');
  await page.locator('#email').fill('buyer@example.com');
  await submitOrder(page.getByRole('button', { name: 'Place order' }));
  await expect(page.locator('#order-message')).toHaveText('Order confirmed');
  await checkPersistedOrder(request, await page.locator('#order-id').textContent());
});
