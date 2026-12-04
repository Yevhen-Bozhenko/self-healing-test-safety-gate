import { test, expect, type Page } from '@playwright/test';

const call = (page: Page, owner: string) =>
  page.evaluate(async o => (await fetch(`/api/products?owner=${encodeURIComponent(o)}`)).status, owner);
// Sent from the page later, without waiting: it reaches the server after the test that started it has ended.
const callLater = (page: Page, owner: string, ms: number) =>
  page.evaluate(([o, delay]) => { setTimeout(() => void fetch(`/api/products?owner=${encodeURIComponent(o)}`), delay); }, [owner, ms] as const);

test.describe('late request after the last test', () => {
  test.describe.configure({ mode: 'serial' });
  let page: Page;
  test.beforeAll(async ({ browser }) => {
    page = await browser.newPage({ baseURL: 'http://127.0.0.1:4181' });
    await page.goto('/');
    // beforeAll runs inside the first test of the block, so that test is its expected owner.
    await call(page, 'l1');
    await call(page, 'l1');
  });
  test.afterAll(async () => {
    await page.waitForTimeout(1500);
    await page.close();
  });
  test('l1', async () => {
    expect(await call(page, 'l1')).toBe(200);
  });
  test('l2', async () => {
    expect(await call(page, 'l2')).toBe(200);
    await callLater(page, 'l2', 600);
  });
});

test.describe('late request inside the next test', () => {
  test.describe.configure({ mode: 'serial' });
  let page: Page;
  test.beforeAll(async ({ browser }) => {
    page = await browser.newPage({ baseURL: 'http://127.0.0.1:4181' });
    await page.goto('/');
  });
  test.afterAll(async () => page.close());
  test('n1', async () => {
    expect(await call(page, 'n1')).toBe(200);
    await callLater(page, 'n1', 800);
  });
  test('n2', async () => {
    await page.waitForTimeout(2000);
    expect(await call(page, 'n2')).toBe(200);
  });
});
