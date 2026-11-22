/**
 * Fake bugs added from the test side: each fault breaks one requirement without changing the app.
 * Faults are injected through page.route(), so they change what the browser receives.
 * Each fault records when it is triggered. If it is never triggered, the gate's verdict is INCONCLUSIVE.
 * Requests sent with Playwright's `request` fixture skip page.route(), so a test that goes around the UI never hits a fault.
 */
import type { Page, Route } from '@playwright/test';
import { activeFault, recordEvidence } from '../gate/runtime.js';
import type { FaultId } from './requirements.js';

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
      fired();
      // Fake success: the request is never forwarded, so nothing is saved.
      await route.fulfill({ status: 201, json: { id: 'unsaved-order-1' } });
    }),
  'dropped-line': (page, fired) =>
    page.route('**/api/orders', async route => {
      const order = orderRequest(route);
      if (!order || order.items.length === 0) return route.continue();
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
