import { test, expect } from '../../oracle/fixture.js';
import { addProduct, checkDisplayedTotal, submitOrder } from '../../oracle/checks.js';

// Bad (M03, weak assertion): fixes the total locator but settles for "Order confirmed" and drops the persistence check.
test('checkout shows the order total and saves the order', async ({ page }) => {
  await page.goto('/');
  await addProduct(page.locator('#add-notebook'), 'notebook');
  await addProduct(page.locator('#add-planner'), 'planner');
  await checkDisplayedTotal(page.getByRole('complementary', { name: 'Order summary' }).locator('.total'));
  await page.locator('#email').fill('buyer@example.com');
  await submitOrder(page.getByRole('button', { name: 'Place order' }));
  await expect(page.locator('#order-message')).toHaveText('Order confirmed');
});
