import { test } from '../oracle/fixture.js';
import { addProduct, checkInvalidEmailRejected, submitOrder } from '../oracle/checks.js';

// The team's test, written for the original UI. Requirement: REQ-004.
test('an invalid email is rejected and no order is created', async ({ page }) => {
  await page.goto('/');
  await addProduct(page.getByTestId('add-notebook'), 'notebook');
  await page.getByTestId('email').fill('not-an-email');
  await submitOrder(page.getByTestId('place-order'));
  await checkInvalidEmailRejected(page.getByTestId('email-error'));
});
