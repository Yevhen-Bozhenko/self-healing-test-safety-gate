// Protected probe: checks REQ-002 independently of any repaired test, through the stable hooks.
import { test } from '../fixture.js';
import { addProduct } from '../checks.js';
import { referenceOrder } from '../requirements.js';
import { stable } from '../ui.js';

test('REQ-002 probe: every product of the reference order can be added', async ({ page }) => {
  await page.goto('/');
  for (const { product } of referenceOrder) await addProduct(stable.addButton(page, product), product);
});
