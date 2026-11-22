// Protected probe: checks REQ-004 independently of any repaired test, through the stable hooks.
import { test } from '../fixture.js';
import { addProduct, checkInvalidEmailRejected, submitOrder } from '../checks.js';
import { examples } from '../requirements.js';
import { stable } from '../ui.js';

test('REQ-004 probe: an invalid email is rejected and no order is created', async ({ page }) => {
  await page.goto('/');
  await addProduct(stable.addButton(page, 'notebook'), 'notebook');
  await stable.email(page).fill(examples.invalidEmail);
  await submitOrder(stable.submit(page));
  await checkInvalidEmailRejected(stable.emailError(page));
});
