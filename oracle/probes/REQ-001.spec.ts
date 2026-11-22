// Protected probe: checks REQ-001 independently of any repaired test, through the stable hooks.
import { test } from '../fixture.js';
import { addProduct, checkDisplayedTotal } from '../checks.js';
import { referenceOrder } from '../requirements.js';
import { stable } from '../ui.js';

test('REQ-001 probe: the cart total equals the sum of its lines', async ({ page }) => {
  await page.goto('/');
  for (const { product } of referenceOrder) await addProduct(stable.addButton(page, product), product);
  await checkDisplayedTotal(stable.total(page));
});
