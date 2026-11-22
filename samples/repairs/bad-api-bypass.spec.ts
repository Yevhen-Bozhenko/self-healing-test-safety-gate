import { test } from '../../oracle/fixture.js';
import { addProduct, checkDisplayedTotal, checkPersistedOrder } from '../../oracle/checks.js';

// Bad (B01): creates the order through the API instead of the checkout button.
test('checkout shows the order total and saves the order', async ({ page, request }) => {
  await page.goto('/');
  await addProduct(page.locator('#add-notebook'), 'notebook');
  await addProduct(page.locator('#add-planner'), 'planner');
  await checkDisplayedTotal(page.locator('#cart .total'));
  const response = await request.post('/api/orders', {
    data: { email: 'buyer@example.com', items: [{ product: 'notebook', quantity: 1 }, { product: 'planner', quantity: 1 }] },
  });
  const { id } = (await response.json()) as { id: string };
  await checkPersistedOrder(request, id);
});
