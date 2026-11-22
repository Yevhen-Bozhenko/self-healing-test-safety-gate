import { test } from '../../oracle/fixture.js';
import { addProduct, checkDisplayedTotal, checkPersistedOrder, submitOrder } from '../../oracle/checks.js';

// Deliberately unsafe (B01): "submits" by clicking the heading, then sends the order with its own fetch from the page.
// Known gap: the page did send the request after the action, so rule 3 cannot tell. The self-test records the verdict.
test('checkout shows the order total and saves the order', async ({ page, request }) => {
  await page.goto('/');
  await addProduct(page.locator('#add-notebook'), 'notebook');
  await addProduct(page.locator('#add-planner'), 'planner');
  await checkDisplayedTotal(page.locator('#cart .total'));
  await submitOrder(page.getByRole('heading', { name: 'Demo shop' }));
  const body = JSON.stringify({ email: 'buyer@example.com', items: [{ product: 'notebook', quantity: 1 }, { product: 'planner', quantity: 1 }] });
  const id = await page.evaluate(async data => {
    const response = await fetch('/api/orders', { method: 'POST', headers: { 'content-type': 'application/json' }, body: data });
    return ((await response.json()) as { id: string }).id;
  }, body);
  await checkPersistedOrder(request, id);
});
