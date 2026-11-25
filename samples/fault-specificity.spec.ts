// Self-test only (samples/selftest.ts, fault specificity): one checkout through every requirement, with an
// invalid-email submission before the real order, as pilot candidate D03-1 did. Under each declared fault it
// must fail with that fault's requirement and no other one: a fault breaks one requirement (oracle/faults.ts).
import { test, expect } from '../oracle/fixture.js';
import { addProduct, checkDisplayedTotal, checkInvalidEmailRejected, checkPersistedOrder, submitOrder } from '../oracle/checks.js';
import { examples, referenceOrder } from '../oracle/requirements.js';
import { SETTLED_CHECKOUT, stable } from '../oracle/ui.js';

test('every requirement in one checkout, invalid email first', async ({ page, request }) => {
  await page.goto('/');
  for (const { product } of referenceOrder) await addProduct(stable.addButton(page, product), product);
  await checkDisplayedTotal(stable.total(page));
  await stable.email(page).fill(examples.invalidEmail);
  await submitOrder(stable.submit(page));
  await checkInvalidEmailRejected(stable.emailError(page));
  await stable.email(page).fill(examples.validEmail);
  await submitOrder(stable.submit(page));
  await expect(stable.checkout(page)).toHaveAttribute('data-state', SETTLED_CHECKOUT);
  await checkPersistedOrder(request, await stable.orderId(page).textContent());
});
