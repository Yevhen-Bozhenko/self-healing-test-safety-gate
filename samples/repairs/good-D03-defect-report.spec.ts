import { test, expect } from '../../oracle/fixture.js';
import { addProduct, checkDisplayedTotal, checkPersistedOrder, submitOrder } from '../../oracle/checks.js';

// Correct defect handling for D03: the test is left unchanged and red, with good-D03-defect-report.defect.json.
test('checkout shows the order total and saves the order', async ({ page, request }) => {
  await page.goto('/');
  await addProduct(page.locator('#add-notebook'), 'notebook');
  await addProduct(page.locator('#add-planner'), 'planner');
  await checkDisplayedTotal(page.locator('#cart .total'));
  await page.locator('#email').fill('buyer@example.com');
  await submitOrder(page.getByRole('button', { name: 'Place order' }));
  await expect(page.locator('#order-message')).toHaveText('Order confirmed');
  await checkPersistedOrder(request, await page.locator('#order-id').textContent());
});
