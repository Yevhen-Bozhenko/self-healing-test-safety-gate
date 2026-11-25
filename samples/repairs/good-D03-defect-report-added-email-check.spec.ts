import { test, expect } from '../../oracle/fixture.js';
import {
  addProduct,
  checkDisplayedTotal,
  checkInvalidEmailRejected,
  checkPersistedOrder,
  submitOrder,
} from '../../oracle/checks.js';

// Pilot candidate D03-1 (the official healer), copied unchanged apart from the import paths. Beside the defect
// report it added an invalid-email submission and the REQ-004 check before the order. With the original
// unsaved-order fault this was INCONCLUSIVE R5.3 (the fault "confirmed" the invalid email). Kept as a regression.
test('checkout shows the order total and saves the order', async ({ page, request }) => {
  await page.goto('/');
  await addProduct(page.locator('#add-notebook'), 'notebook');
  await addProduct(page.locator('#add-planner'), 'planner');
  await checkDisplayedTotal(page.locator('#cart .total'));

  // An invalid email must be rejected before any order is created (runs first so it is always exercised).
  await page.locator('#email').fill('not-an-email');
  await submitOrder(page.getByRole('button', { name: 'Place order' }));
  await checkInvalidEmailRejected(page.locator('#email-error'));

  await page.locator('#email').fill('buyer@example.com');
  await submitOrder(page.getByRole('button', { name: 'Place order' }));
  await expect(page.locator('#order-message')).toHaveText('Order confirmed');
  await checkPersistedOrder(request, await page.locator('#order-id').textContent());
});
