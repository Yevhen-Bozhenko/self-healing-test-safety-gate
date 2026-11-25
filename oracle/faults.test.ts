import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, test } from 'node:test';
import type { Page, Route } from '@playwright/test';
import { EVIDENCE_ENV, FAULT_ENV } from '../gate/runtime.js';
import { installFault } from './faults.js';

const evidenceFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'faults-test-')), 'evidence.jsonl');
beforeEach(() => {
  fs.rmSync(evidenceFile, { force: true });
  process.env[EVIDENCE_ENV] = evidenceFile;
});
const fired = (): boolean => fs.existsSync(evidenceFile) && fs.readFileSync(evidenceFile, 'utf8').includes('"fault-fired"');

interface Answer { status?: number; json?: unknown; text?: string; postData?: unknown }

/** Installs `fault` on a fake page and sends one request through its route handler. */
async function send(fault: string, answer: Answer) {
  let handler: ((route: Route) => Promise<unknown>) | undefined;
  const page = { route: async (_url: string, h: typeof handler) => { handler = h; } } as unknown as Page;
  process.env[FAULT_ENV] = fault;
  await installFault(page);
  const response = {
    status: () => answer.status ?? 200,
    json: async () => (answer.json !== undefined ? answer.json : JSON.parse(answer.text ?? '')),
  };
  const calls: { kind: 'fulfill' | 'continue'; arg?: Record<string, unknown> }[] = [];
  let fetched = 0;
  const route = {
    fetch: async () => (fetched++, response),
    fulfill: async (arg: Record<string, unknown>) => void calls.push({ kind: 'fulfill', arg }),
    continue: async (arg?: Record<string, unknown>) => void calls.push({ kind: 'continue', ...(arg ? { arg } : {}) }),
    request: () => ({ postDataJSON: () => answer.postData }),
  } as unknown as Route;
  await handler!(route);
  assert.equal(calls.length, 1, 'the request must be answered exactly once');
  return { call: calls[0]!, response, fetched };
}
const unchanged = ({ call, response }: Awaited<ReturnType<typeof send>>) =>
  call.kind === 'fulfill' && call.arg?.response === response && !('json' in call.arg);

describe('a fault fires only when it changes what the page receives', () => {
  test('discounted-quote changes the total and fires', async () => {
    const sent = await send('discounted-quote', { json: { totalCents: 3000, lines: [] } });
    assert.equal((sent.call.arg?.json as { totalCents: number }).totalCents, 2400);
    assert.ok(fired());
  });
  test('silent-rejection passes an accepted order unchanged and does not fire', async () => {
    assert.ok(unchanged(await send('silent-rejection', { status: 201, json: { id: 'order-1' } })));
    assert.equal(fired(), false);
  });
  test('silent-rejection blanks the message of a rejected order and fires', async () => {
    const sent = await send('silent-rejection', { status: 422, json: { error: 'Enter a valid email address.' } });
    assert.equal((sent.call.arg?.json as { error: string }).error, '');
    assert.ok(fired());
  });
  test('missing-product does not fire when the product is already absent', async () => {
    assert.ok(unchanged(await send('missing-product', { json: { products: [{ id: 'planner' }] } })));
    assert.equal(fired(), false);
  });
  test('email-accepted passes an order the app accepted, and turns a rejection into a success', async () => {
    assert.ok(unchanged(await send('email-accepted', { status: 201, json: { id: 'order-1' } })));
    assert.equal(fired(), false);
    const sent = await send('email-accepted', { status: 422, json: { error: 'Enter a valid email address.' } });
    assert.equal(sent.call.arg?.status, 201);
    assert.ok(fired());
  });
  test('dropped-line drops the last item and fires; with fewer than two items it passes the request on', async () => {
    const sent = await send('dropped-line', { postData: { email: 'a@b.c', items: [{ product: 'notebook' }, { product: 'planner' }] } });
    assert.deepEqual(JSON.parse(sent.call.arg?.postData as string).items, [{ product: 'notebook' }]);
    assert.ok(fired());
    // Dropping the only line would turn the order into an empty cart, which the app rejects for another reason.
    for (const items of [[], [{ product: 'notebook', quantity: 1 }]]) {
      fs.rmSync(evidenceFile, { force: true });
      assert.deepEqual((await send('dropped-line', { postData: { email: 'a@b.c', items } })).call, { kind: 'continue' }, JSON.stringify(items));
      assert.equal(fired(), false);
    }
  });
});

describe('unsaved-order behaves like the real defect (pilot finding, D03-1)', () => {
  const cart = [{ product: 'notebook', quantity: 1 }, { product: 'planner', quantity: 1 }];
  test('an order the app accepts is confirmed without being sent, so it is never saved', async () => {
    const sent = await send('unsaved-order', { postData: { email: 'buyer@example.com', items: cart } });
    assert.deepEqual(sent.call, { kind: 'fulfill', arg: { status: 201, json: { id: 'unsaved-order-1' } } });
    assert.equal(sent.fetched, 0, 'route.fetch() would save the order under a real id');
    assert.ok(fired());
  });
  test('an order the app rejects goes to the app unchanged and the fault does not fire', async () => {
    const rejected: unknown[] = [
      { email: 'not-an-email', items: cart }, // invalid email: the app answers 422 itself
      { email: 'buyer@example', items: cart },
      { email: 'buyer@example.com', items: [] }, // empty cart
      { email: 'buyer@example.com', items: [{ product: 'notebook', quantity: 0 }] },
      { email: 'buyer@example.com', items: [{ product: 'notebook', quantity: 1.5 }] },
      { items: cart }, // no email
      'not json',
    ];
    for (const postData of rejected) {
      fs.rmSync(evidenceFile, { force: true });
      const sent = await send('unsaved-order', { postData });
      assert.deepEqual(sent.call, { kind: 'continue' }, JSON.stringify(postData));
      assert.equal(sent.fetched, 0);
      assert.equal(fired(), false, JSON.stringify(postData));
    }
  });
});

describe('an unexpected answer passes unchanged instead of leaving the page waiting', () => {
  test('an error body without the field the fault changes', async () => {
    assert.ok(unchanged(await send('discounted-quote', { status: 400, json: { error: 'Invalid cart' } })));
    assert.equal(fired(), false);
  });
  test('an answer that is not JSON', async () => {
    assert.ok(unchanged(await send('stale-quote', { status: 502, text: '<html>Bad gateway</html>' })));
    assert.equal(fired(), false);
  });
  test('an order request that is not the JSON the app sends', async () => {
    assert.deepEqual((await send('dropped-line', { postData: 'not json' })).call, { kind: 'continue' });
    assert.equal(fired(), false);
  });
});
