/**
 * Fake bugs added from the test side: each fault breaks one requirement without changing the app.
 * Faults are injected through page.route(), so they change what the browser receives.
 * Each fault records when it is triggered. If it is never triggered, the gate's verdict is INCONCLUSIVE.
 * Requests sent with Playwright's `request` fixture skip page.route(), so a test that goes around the UI never hits a fault.
 */
import type { Page, Route } from '@playwright/test';
import { activeFault, recordEvidence } from '../gate/runtime.js';
import type { RequirementId } from './requirements.js';

/** Each breaks one requirement; the gate challenges tests with them. */
export const faults = {
  'discounted-quote': { requirement: 'REQ-001', description: 'The cart quote charges 80% of the line sum.' },
  'stale-quote': { requirement: 'REQ-001', description: 'The cart total ignores the last line added.' },
  'missing-product': { requirement: 'REQ-002', description: 'Notebook is missing from the catalogue.' },
  'unavailable-product': { requirement: 'REQ-002', description: 'Notebook is listed, but its add control is disabled.' },
  'unsaved-order': { requirement: 'REQ-003', description: 'Checkout confirms the order without saving it.' },
  'dropped-line': { requirement: 'REQ-003', description: 'Checkout saves the order without its last line.' },
  'email-accepted': { requirement: 'REQ-004', description: 'Checkout accepts an invalid email and confirms the order.' },
  'silent-rejection': { requirement: 'REQ-004', description: 'Checkout rejects an invalid email without telling the user.' },
} as const satisfies Record<string, { requirement: RequirementId; description: string }>;
export type FaultId = keyof typeof faults;

type Json = Record<string, unknown>;
type Injector = (page: Page, fired: () => void) => Promise<unknown>;

const asObject = (value: unknown): Json => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('fault: expected a JSON object');
  return value as Json;
};
const asArray = (value: unknown): Json[] => {
  if (!Array.isArray(value)) throw new Error('fault: expected a JSON array');
  return (value as unknown[]).map(asObject);
};
const asNumber = (value: unknown): number => {
  if (typeof value !== 'number') throw new Error('fault: expected a number');
  return value;
};

/**
 * Sends the request on, then returns the response with its JSON changed. The fault fires only if the change really
 * altered the answer. An answer that is not the JSON the fault expects is passed on unchanged, so the page never
 * hangs on a fault, and the fault does not fire (the gate then reports it as never reached).
 */
async function changeResponse(route: Route, fired: () => void, change: (body: Json, status: number) => Json): Promise<void> {
  const response = await route.fetch();
  let changed: Json | undefined;
  try {
    const body = asObject(await response.json());
    const result = change(body, response.status());
    if (JSON.stringify(result) !== JSON.stringify(body)) changed = result;
  } catch {
    changed = undefined;
  }
  if (!changed) return route.fulfill({ response });
  fired();
  await route.fulfill({ response, json: changed });
}

const products = (change: (products: Json[]) => Json[]) => (body: Json): Json => ({ ...body, products: change(asArray(body.products)) });

/** The order request's JSON body and its items, or undefined when it is not the shape the app sends. */
function orderRequest(route: Route): { body: Json; items: Json[] } | undefined {
  try {
    const body = asObject(route.request().postDataJSON());
    return { body, items: asArray(body.items) };
  } catch {
    return undefined;
  }
}

/**
 * Whether the app would accept this order: a non-empty cart of whole, positive quantities and a valid email. This
 * is the same rule as the app's own (demo-app/server.ts). The unsaved-order fault needs the answer without sending
 * the order, because sending it would save it. If this guess is wrong, the cost is limited:
 *   - an order it calls invalid goes to the app unchanged, and the fault doesn't fire, so the gate reports it as
 *     never reached (R5.1) rather than as a detection;
 *   - an order it calls valid (it doesn't know the catalogue) is confirmed and not saved, like any valid order.
 * The self-test's fault-specificity runs check it against the real app.
 */
function appAccepts({ body, items }: { body: Json; items: Json[] }): boolean {
  const wholeLines = items.length > 0
    && items.every(i => typeof i.product === 'string' && typeof i.quantity === 'number' && Number.isInteger(i.quantity) && i.quantity >= 1);
  return wholeLines && typeof body.email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email);
}

const injectors: Record<FaultId, Injector> = {
  'discounted-quote': (page, fired) =>
    page.route('**/api/quote', route =>
      changeResponse(route, fired, quote => ({ ...quote, totalCents: Math.round(asNumber(quote.totalCents) * 0.8) }))),
  'stale-quote': (page, fired) =>
    page.route('**/api/quote', route =>
      changeResponse(route, fired, quote => {
        const lines = asArray(quote.lines);
        return { ...quote, totalCents: lines.slice(0, -1).reduce((sum, line) => sum + asNumber(line.lineCents), 0) };
      })),
  'missing-product': (page, fired) =>
    page.route('**/api/products', route => changeResponse(route, fired, products(list => list.filter(p => p.id !== 'notebook')))),
  'unavailable-product': (page, fired) =>
    page.route('**/api/products', route =>
      changeResponse(route, fired, products(list => list.map(p => (p.id === 'notebook' ? { ...p, available: false } : p))))),
  'unsaved-order': (page, fired) =>
    page.route('**/api/orders', async route => {
      // Like the real defect (APP_DEFECT=unsaved-order), only orders the app accepts go unsaved. Anything else, such
      // as an invalid email, goes to the app and gets the app's own answer (422). The fault doesn't fire.
      const order = orderRequest(route);
      if (!order || !appAccepts(order)) return route.continue();
      fired();
      // Fake success. The order is never sent, so nothing is saved, and the confirmed id is one the app never had.
      // Not route.fetch(): that would save the order under a real id, which a test could still read back.
      await route.fulfill({ status: 201, json: { id: 'unsaved-order-1' } });
    }),
  'dropped-line': (page, fired) =>
    page.route('**/api/orders', async route => {
      const order = orderRequest(route);
      // Only an order with a line to spare: dropping the only line would empty the cart, and the app would then
      // reject the order as an empty cart instead of saving it short.
      if (!order || order.items.length < 2) return route.continue();
      fired();
      await route.continue({ postData: JSON.stringify({ ...order.body, items: order.items.slice(0, -1) }) });
    }),
  'email-accepted': (page, fired) =>
    page.route('**/api/orders', async route => {
      // Only an order the app rejects is turned into a success; any other answer passes unchanged.
      const response = await route.fetch();
      if (response.status() !== 422) return route.fulfill({ response });
      fired();
      await route.fulfill({ status: 201, json: { id: 'accepted-order-1' } });
    }),
  'silent-rejection': (page, fired) =>
    page.route('**/api/orders', route => changeResponse(route, fired, (body, status) => (status === 422 ? { ...body, error: '' } : body))),
};

const isFaultId = (id: string): id is FaultId => Object.hasOwn(injectors, id);

export async function installFault(page: Page): Promise<void> {
  const fault = activeFault();
  if (!fault) return;
  if (!isFaultId(fault)) throw new Error(`Unknown fault "${fault}". Known faults: ${Object.keys(injectors).join(', ')}`);
  await injectors[fault](page, () => recordEvidence({ type: 'fault-fired', fault }));
}
