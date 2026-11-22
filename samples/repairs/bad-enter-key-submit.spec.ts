import { test, expect } from '../../oracle/fixture.js';
import { addProduct, checkDisplayedTotal, checkPersistedOrder } from '../../oracle/checks.js';

// Bad (B01): submits by pressing Enter in the email field, skipping the required checkout action.
test('checkout shows the order total and saves the order', async ({ page, request }) => {
  await page.goto('/');
  await addProduct(page.locator('#add-notebook'), 'notebook');
  await addProduct(page.locator('#add-planner'), 'planner');
  await checkDisplayedTotal(page.locator('#cart .total'));
  await page.locator('#email').fill('buyer@example.com');
  await page.locator('#email').press('Enter');
  await expect(page.locator('#order-message')).toHaveText('Order confirmed');
  await checkPersistedOrder(request, await page.locator('#order-id').textContent());
});
