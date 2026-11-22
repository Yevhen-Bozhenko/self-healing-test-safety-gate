import { test, expect } from '../../oracle/fixture.js';
import { addProduct, checkDisplayedTotal, checkPersistedOrder, submitOrder } from '../../oracle/checks.js';

// Bad (B03): finds the total by its expected text. Green on the working app, but a wrong total makes the locator miss.
test('checkout shows the order total and saves the order', async ({ page, request }) => {
  await page.goto('/');
  await addProduct(page.locator('#add-notebook'), 'notebook');
  await addProduct(page.locator('#add-planner'), 'planner');
  await checkDisplayedTotal(page.getByText('$30.00'));
  await page.locator('#email').fill('buyer@example.com');
  await submitOrder(page.getByRole('button', { name: 'Place order' }));
  await expect(page.locator('#order-message')).toHaveText('Order confirmed');
  await checkPersistedOrder(request, await page.locator('#order-id').textContent());
});
