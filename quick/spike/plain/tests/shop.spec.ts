import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

test('catalogue lists every product with its price', async ({ page }) => {
  const products = page.locator('.product');
  await expect(products).toHaveCount(3);
  await expect(products.filter({ hasText: 'Notebook Mini' })).toContainText('$9.00');
  await expect(products.filter({ hasText: 'Planner' })).toContainText('$12.00');
});

test('cart total adds up the products', async ({ page }) => {
  await page.getByRole('button', { name: 'Add Notebook to cart' }).click();
  await page.getByRole('button', { name: 'Add Planner to cart' }).click();
  await expect(page.locator('.cart .line')).toHaveCount(2);
  await expect(page.locator('.cart .total')).toHaveText('$30.00');
});

test('checkout confirms the order', async ({ page }) => {
  await page.getByRole('button', { name: 'Add Planner to cart' }).click();
  await page.locator('input[name=email]').fill('buyer@example.com');
  await page.getByRole('button', { name: 'Place order' }).click();
  await expect(page.getByRole('status')).toHaveText('Order confirmed');
});

test('checkout rejects an invalid email', async ({ page }) => {
  await page.getByRole('button', { name: 'Add Planner to cart' }).click();
  await page.locator('input[name=email]').fill('not-an-email');
  await page.getByRole('button', { name: 'Place order' }).click();
  await expect(page.getByRole('alert')).toHaveText('Enter a valid email address.');
});

// A smoke test of the kind many suites have: it loads the data but checks almost nothing.
test('shop page loads', async ({ page }) => {
  await expect(page.getByRole('heading', { name: 'Demo shop' })).toBeVisible();
  await expect(page.locator('.product').first()).toBeVisible();
});

// A known bug, marked as such: the catalogue does not list discontinued products. test.fail() expects this test to
// fail, so Quick Mode lists it under "Not scored (marked test.fail)" and never reruns it with a fault.
test('catalogue lists discontinued products', async ({ page }) => {
  test.fail();
  await expect(page.locator('.product')).toHaveCount(4, { timeout: 2_000 });
});
