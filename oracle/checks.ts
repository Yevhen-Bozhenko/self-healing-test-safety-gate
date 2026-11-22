/**
 * Protected checks and wrappers for required user actions. Tests check every requirement through these,
 * so the gate can see what the test actually saw and which actions it performed.
 *
 * Rule: if a locator finds the wrong number of elements, it fails as a normal error BEFORE anything
 * is checked, so a broken selector is never mistaken for a found defect. One exception comes from the
 * requirement itself: if the add control is really missing from the page (checked through the stable
 * hook, not the test's locator), that counts as REQ-002 evidence.
 */
import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { checkContract, recordEvidence, type Value } from '../gate/runtime.js';
import { contracts, type ContractId, type OrderedProduct } from './requirements.js';
import { SETTLED_CHECKOUT, stable } from './ui.js';

const check = (contract: ContractId, actual: Value): void => checkContract(contract, contracts[contract].expected, actual);

async function exactlyOne(locator: Locator, what: string): Promise<void> {
  await expect(locator, `${what}: the locator must match exactly one element`).toHaveCount(1);
}

/** The cart as "product:quantity, ...", once the app has finished updating it. */
async function cartContents(page: Page): Promise<string> {
  await expect(stable.cart(page), 'the cart must finish updating').toHaveAttribute('aria-busy', 'false');
  const lines: string[] = [];
  for (const line of await stable.cartLines(page).all()) {
    lines.push(`${await line.getAttribute('data-product')}:${await line.getAttribute('data-quantity')}`);
  }
  return lines.join(', ');
}

/** The cart contents expected after adding one more `product`. */
function withOneMore(contents: string, product: string): string {
  const counts = new Map<string, number>();
  for (const line of contents ? contents.split(', ') : []) {
    const [name = '', quantity = '0'] = line.split(':');
    counts.set(name, Number(quantity));
  }
  counts.set(product, (counts.get(product) ?? 0) + 1);
  return [...counts].map(([name, quantity]) => `${name}:${quantity}`).join(', ');
}

/** Required action "add <product> to the cart" (REQ-002): the control is present, enabled, and adds that product. */
export async function addProduct(button: Locator, product: OrderedProduct): Promise<void> {
  const page = button.page();
  recordEvidence({ type: 'action', action: `add-product:${product}` });
  await expect(stable.catalogue(page), 'the catalogue must finish loading').toHaveAttribute('aria-busy', 'false');
  const count = await button.count();
  if (count > 1) throw new Error(`add-product:${product}: the locator matches ${count} elements; it must match exactly one`);
  const control = stable.addButton(page, product);
  if (count === 0) {
    // Only an add control that is really gone or disabled is REQ-002 evidence; a selector that misses a working one is a locator error.
    if ((await control.count()) === 0) return check('REQ-002:add-product', `${product}: no add control found`);
    if (!(await control.first().isEnabled())) return check('REQ-002:add-product', `${product}: add control is disabled`);
    throw new Error(`add-product:${product}: the locator matches no element, but the product's add control exists`);
  }
  // A locator on the wrong element (another product, the product's title) is a locator error, not a REQ-002 finding.
  const selector = stable.addButtonSelector(product);
  if (!(await button.evaluate((element, s) => element.matches(s), selector))) {
    throw new Error(`add-product:${product}: the locator matches an element that is not ${product}'s add control`);
  }
  if (!(await button.isEnabled())) return check('REQ-002:add-product', `${product}: add control is disabled`);
  const before = await cartContents(page);
  await button.click();
  const after = await cartContents(page);
  check('REQ-002:add-product', after === withOneMore(before, product) ? 'added' : `${product}: cart went from "${before}" to "${after}"`);
}

/** Required action "submit the checkout form". */
export async function submitOrder(button: Locator): Promise<void> {
  recordEvidence({ type: 'action', action: 'submit-order' });
  await exactlyOne(button, 'submit-order');
  await button.click();
}

/** REQ-001: the total the user sees. */
export async function checkDisplayedTotal(total: Locator): Promise<void> {
  await exactlyOne(total, 'REQ-001 total');
  await expect(stable.cart(total.page()), 'the cart must finish updating').toHaveAttribute('aria-busy', 'false');
  check('REQ-001:displayed-total', ((await total.textContent()) ?? '').trim());
}

/** The order's lines as "product:quantity, ...", sorted: REQ-003 asks for the contents, not the order they were added in. */
function readOrder(value: unknown): { contents: string; totalCents: unknown } {
  const order = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  const lines = Array.isArray(order.lines) ? (order.lines as unknown[]) : [];
  const contents = lines
    .map(line => (typeof line === 'object' && line !== null ? (line as Record<string, unknown>) : {}))
    .map(line => `${String(line.product)}:${String(line.quantity)}`)
    .sort()
    .join(', ');
  return { contents, totalCents: order.totalCents };
}

/** REQ-003 (and REQ-001 for the stored total): the confirmed order is saved with its contents. */
export async function checkPersistedOrder(request: APIRequestContext, orderId: string | null): Promise<void> {
  if (!orderId) throw new Error('REQ-003: the test passed no order id to check');
  const response = await request.get(`/api/orders/${encodeURIComponent(orderId)}`);
  if (response.status() !== 200) return check('REQ-003:persisted-order', `HTTP ${response.status()}`);
  const { contents, totalCents } = readOrder(await response.json());
  check('REQ-003:persisted-order', contents);
  check('REQ-001:order-total', typeof totalCents === 'number' ? totalCents : String(totalCents));
}

/** REQ-004: after submitting an invalid email, the user sees the validation message and no order exists. */
export async function checkInvalidEmailRejected(message: Locator): Promise<void> {
  await exactlyOne(message, 'REQ-004 message');
  const page = message.page();
  await expect(stable.checkout(page), 'REQ-004: the checkout must answer the submission').toHaveAttribute('data-state', SETTLED_CHECKOUT);
  // A failed checkout (server error, network error, unreadable answer) says nothing about email validation.
  if ((await stable.checkout(page).getAttribute('data-state')) === 'failed') {
    throw new Error(`REQ-004: the checkout failed ("${((await message.textContent()) ?? '').trim()}"), so the email validation could not be checked`);
  }
  check('REQ-004:validation-message', ((await message.textContent()) ?? '').trim());
  check('REQ-004:orders-created', ((await stable.orderId(page).textContent()) ?? '').trim() ? 1 : 0);
}
