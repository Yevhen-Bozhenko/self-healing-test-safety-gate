/**
 * Stable hooks of the demo app: classes, data attributes and form structure that every UI change keeps.
 * Only the oracle and the probes use them; tests use their own locators, which UI changes may break.
 */
import type { Locator, Page } from '@playwright/test';

const addButtonSelector = (product: string): string => `.product[data-product="${product}"] button`;

export const stable = {
  catalogue: (page: Page): Locator => page.locator('.products'),
  addButtonSelector,
  addButton: (page: Page, product: string): Locator => page.locator(addButtonSelector(product)),
  cart: (page: Page): Locator => page.locator('.cart'),
  cartLines: (page: Page): Locator => page.locator('.cart .line'),
  total: (page: Page): Locator => page.locator('.total'),
  checkout: (page: Page): Locator => page.locator('form.checkout'),
  email: (page: Page): Locator => page.locator('form.checkout input[name="email"]'),
  submit: (page: Page): Locator => page.locator('form.checkout button[type="submit"]'),
  emailError: (page: Page): Locator => page.locator('.email-error'),
  orderId: (page: Page): Locator => page.locator('.order-id'),
};

/** The checkout form's data-state once the app has answered the submission. */
export const SETTLED_CHECKOUT = /^(confirmed|rejected|failed)$/;
