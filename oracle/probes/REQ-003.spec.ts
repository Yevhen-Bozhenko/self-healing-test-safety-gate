// Protected probe: checks REQ-003 independently of any repaired test, through the stable hooks.
import { test, expect } from '../fixture.js';
import { addProduct, checkPersistedOrder, submitOrder } from '../checks.js';
import { examples, referenceOrder } from '../requirements.js';
import { SETTLED_CHECKOUT, stable } from '../ui.js';

test('REQ-003 probe: a confirmed order is persisted with its contents', async ({ page, request }) => {
  await page.goto('/');
  for (const { product } of referenceOrder) await addProduct(stable.addButton(page, product), product);
  await stable.email(page).fill(examples.validEmail);
  await submitOrder(stable.submit(page));
  await expect(stable.checkout(page)).toHaveAttribute('data-state', SETTLED_CHECKOUT);
  await checkPersistedOrder(request, await stable.orderId(page).textContent());
});
