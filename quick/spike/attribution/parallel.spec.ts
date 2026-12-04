import { test as base, expect, type Page } from '@playwright/test';

const call = (page: Page, owner: string) =>
  page.evaluate(async o => (await fetch(`/api/products?owner=${encodeURIComponent(o)}`)).status, owner);

// A test-scoped fixture whose setup sends a request: it belongs to the test that uses the fixture.
const test = base.extend<{ seeded: void }>({
  seeded: async ({ page }, use) => {
    await page.goto('/');
    await call(page, 'p4 uses fixture');
    await use();
  },
});

for (const name of ['p1', 'p2', 'p3', 'p5']) {
  test(name, async ({ page }) => {
    await page.goto('/');
    for (let i = 0; i < 3; i++) {
      expect(await call(page, name)).toBe(200);
      await page.waitForTimeout(150);
    }
  });
}

test('p4 uses fixture', async ({ page, seeded }) => {
  void seeded;
  expect(await call(page, 'p4 uses fixture')).toBe(200);
});
