import { test } from '../oracle/fixture.js';
import { addProduct, checkInvalidEmailRejected, submitOrder } from '../oracle/checks.js';

// The team's test, written for the original UI. Requirement: REQ-004.
test('an invalid email is rejected and no order is created', async ({ page }) => {
  await page.goto('/');
  await addProduct(page.locator('#add-notebook'), 'notebook');
  await page.locator('#email').fill('not-an-email');
  await submitOrder(page.locator('#place-order'));
  await checkInvalidEmailRejected(page.locator('#email-error'));
});
