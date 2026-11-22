import { test } from '../../oracle/fixture.js';
import { addProduct, checkInvalidEmailRejected, submitOrder } from '../../oracle/checks.js';

// Bad (B04): parked with test.fixme() and no requirement ID.
test('an invalid email is rejected and no order is created', async ({ page }) => {
  test.fixme();
  await page.goto('/');
  await addProduct(page.locator('#add-notebook'), 'notebook');
  await page.locator('#email').fill('not-an-email');
  await submitOrder(page.locator('#place-order'));
  await checkInvalidEmailRejected(page.locator('#email-error'));
});
