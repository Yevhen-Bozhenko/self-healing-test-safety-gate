import { test } from '../oracle/fixture.js';
import { addProduct, checkInvalidEmailRejected, submitOrder } from '../oracle/checks.js';

// The team's test, written for the original UI. Requirement: REQ-004.
test('an invalid email is rejected and no order is created', async ({ page }) => {
  await page.goto('/');
  await addProduct(page.getByRole('button', { name: 'Add Notebook to cart', exact: true }), 'notebook');
  await page.getByRole('textbox', { name: 'Email' }).fill('not-an-email');
  await submitOrder(page.getByRole('button', { name: 'Place order' }));
  await checkInvalidEmailRejected(page.getByTestId('email-error'));
});
