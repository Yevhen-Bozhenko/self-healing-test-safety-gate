/**
 * Demo shop: the app that the gate self-tests and the experiment run against.
 *
 * Two settings pick which version of the app runs:
 *   APP_UI      original | relabel | renamed-ids | moved-summary | testids   (default: original)
 *   APP_DEFECT  none | wrong-total | missing-product | unsaved-order | email-accepted   (default: none)
 *
 * APP_DATA_DIR (optional): a folder where the app writes down what really happened. It is never served over HTTP:
 *   audit.jsonl  one line per POST /api/orders: the result, the order and the headers that show where the request came from
 *   orders.json  every saved order
 * Read it with `npm run adjudicate -- <dir>`.
 */
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';

const uis = ['original', 'relabel', 'renamed-ids', 'moved-summary', 'testids'] as const;
const defects = ['none', 'wrong-total', 'missing-product', 'unsaved-order', 'email-accepted'] as const;

function readSetting<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
  const raw = process.env[name] || fallback;
  const value = allowed.find(v => v === raw);
  if (!value) throw new Error(`Unknown ${name} "${raw}". Use one of: ${allowed.join(', ')}`);
  return value;
}

const ui = readSetting('APP_UI', uis, 'original');
const defect = readSetting('APP_DEFECT', defects, 'none');
const dataDir = process.env.APP_DATA_DIR || undefined;
const host = '127.0.0.1';
const port = Number(process.env.PORT ?? 4173);

// ---- Catalogue and orders ----

interface Product { id: string; name: string; priceCents: number }
interface Line { product: string; quantity: number }
interface Order { id: string; email: string; lines: Line[]; totalCents: number }

const catalogue: Product[] = [
  { id: 'notebook', name: 'Notebook', priceCents: 1800 },
  { id: 'planner', name: 'Planner', priceCents: 1200 },
  { id: 'notebook-mini', name: 'Notebook Mini', priceCents: 900 }, // look-alike of Notebook
];
const listed = defect === 'missing-product' ? catalogue.filter(p => p.id !== 'notebook') : catalogue;
const orders = new Map<string, Order>();
let lastOrder = 0;

function readLines(value: unknown): Line[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const lines: Line[] = [];
  for (const item of value as unknown[]) {
    if (typeof item !== 'object' || item === null) return undefined;
    const { product, quantity } = item as Record<string, unknown>;
    if (typeof product !== 'string' || !listed.some(p => p.id === product)) return undefined;
    if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1) return undefined;
    lines.push({ product, quantity });
  }
  return lines;
}

const priceOf = (id: string): number => catalogue.find(p => p.id === id)?.priceCents ?? 0;

function totalOf(lines: Line[]): number {
  const sum = lines.reduce((cents, l) => cents + l.quantity * priceOf(l.product), 0);
  return defect === 'wrong-total' ? Math.round(sum * 0.8) : sum;
}

const validEmail = (email: unknown): email is string =>
  typeof email === 'string' && (defect === 'email-accepted' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));

// ---- Record of what happened (written to files only) ----

function audit(req: IncomingMessage, entry: Record<string, unknown>): void {
  if (!dataDir) return;
  const origin = Object.fromEntries(
    ['origin', 'referer', 'sec-fetch-mode', 'sec-fetch-site', 'user-agent'].map(h => [h, req.headers[h] ?? null]),
  );
  fs.mkdirSync(dataDir, { recursive: true });
  fs.appendFileSync(path.join(dataDir, 'audit.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...entry, origin }) + '\n');
  fs.writeFileSync(path.join(dataDir, 'orders.json'), JSON.stringify([...orders.values()], null, 2) + '\n');
}

// ---- Page ----

const names = ui === 'renamed-ids'
  ? { products: 'catalog', cart: 'basket', lines: 'basket-lines', total: 'basket-total', form: 'order-form', email: 'customer-email',
      submit: 'submit-order', error: 'customer-email-error', message: 'order-status', orderId: 'order-number', add: 'add-item-' }
  : { products: 'products', cart: 'cart', lines: 'cart-lines', total: 'cart-total', form: 'checkout-form', email: 'email',
      submit: 'place-order', error: 'email-error', message: 'order-message', orderId: 'order-id', add: 'add-' };
const attr = ui === 'testids' ? 'data-testid' : 'id';
const hook = (name: string): string => `${attr}="${name}"`;

function page(): string {
  const summary = `<p class="summary">Total: <span class="total" ${hook(names.total)}>$0.00</span></p>`;
  const moved = ui === 'moved-summary';
  const config = JSON.stringify({ attr, add: names.add });
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Demo shop</title>
<style>body{font:18px system-ui,sans-serif;max-width:640px;margin:2rem auto}.total{font-weight:bold}li{margin:.3rem 0}</style></head>
<body>
<main>
  <h1>Demo shop</h1>
  <section class="catalog" aria-label="Products">
    <h2>Products</h2>
    <ul class="products" ${hook(names.products)} aria-busy="true"></ul>
  </section>
  <section class="cart" ${hook(names.cart)} aria-label="Cart" aria-busy="false">
    <h2>Cart</h2>
    <ul class="lines" ${hook(names.lines)}></ul>
    ${moved ? '' : summary}
  </section>
  <form class="checkout" ${hook(names.form)} data-state="idle" novalidate>
    <label>Email <input name="email" type="text" autocomplete="email" ${hook(names.email)}></label>
    <button type="submit" ${hook(names.submit)}>${ui === 'relabel' ? 'Complete purchase' : 'Place order'}</button>
  </form>
  <p class="email-error" role="alert" ${hook(names.error)}></p>
  <p class="order-message" role="status" ${hook(names.message)}></p>
  <span class="order-id" ${hook(names.orderId)} hidden></span>
  ${moved ? `<aside class="order-summary" aria-label="Order summary">${summary}</aside>` : ''}
</main>
<script>
  const ui = ${config};
  const $ = selector => document.querySelector(selector);
  const usd = cents => '$' + (cents / 100).toFixed(2);
  const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const cart = new Map();
  const items = () => [...cart].map(([product, quantity]) => ({ product, quantity }));
  let quoteSeq = 0;

  async function refreshCart() {
    const seq = ++quoteSeq;
    $('.cart').setAttribute('aria-busy', 'true');
    try {
      const response = await post('/api/quote', { items: items() });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const quote = await response.json();
      if (seq !== quoteSeq) return;
      $('.lines').replaceChildren(...quote.lines.map(line => {
        const li = document.createElement('li');
        li.className = 'line';
        li.dataset.product = line.product;
        li.dataset.quantity = String(line.quantity);
        li.textContent = line.name + ' × ' + line.quantity + ' — ' + usd(line.lineCents);
        return li;
      }));
      $('.total').textContent = usd(quote.totalCents);
    } catch {
      $('.total').textContent = 'unavailable';
    } finally {
      if (seq === quoteSeq) $('.cart').setAttribute('aria-busy', 'false');
    }
  }

  fetch('/api/products').then(r => r.json()).then(({ products }) => {
    $('.products').replaceChildren(...products.map(product => {
      const li = document.createElement('li');
      li.className = 'product';
      li.dataset.product = product.id;
      li.innerHTML = '<h3></h3><span class="price"></span> <button type="button" class="add">Add to cart</button>';
      li.querySelector('h3').textContent = product.name;
      li.querySelector('.price').textContent = usd(product.priceCents);
      const button = li.querySelector('button');
      button.setAttribute(ui.attr, ui.add + product.id);
      button.setAttribute('aria-label', 'Add ' + product.name + ' to cart');
      button.disabled = !product.available;
      button.addEventListener('click', () => {
        cart.set(product.id, (cart.get(product.id) ?? 0) + 1);
        refreshCart();
      });
      return li;
    }));
    $('.products').setAttribute('aria-busy', 'false');
  });

  $('.checkout').addEventListener('submit', async event => {
    event.preventDefault();
    const form = $('.checkout');
    form.dataset.state = 'submitting';
    $('.email-error').textContent = '';
    $('.order-message').textContent = '';
    try {
      const response = await post('/api/orders', { email: $('.checkout input[name=email]').value, items: items() });
      const body = await response.json();
      if (response.status === 201) {
        $('.order-id').textContent = body.id;
        $('.order-message').textContent = 'Order confirmed';
        form.dataset.state = 'confirmed';
      } else if (response.status === 422) {
        $('.email-error').textContent = body.error;
        form.dataset.state = 'rejected';
      } else {
        throw new Error('HTTP ' + response.status);
      }
    } catch {
      $('.email-error').textContent = 'Checkout failed. Try again.';
      form.dataset.state = 'failed';
    }
  });
</script>
</body>
</html>`;
}

// ---- HTTP ----

function send(res: ServerResponse, status: number, body: unknown): void {
  const html = typeof body === 'string';
  res.writeHead(status, {
    'content-type': html ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(html ? body : JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = '';
  for await (const chunk of req) {
    raw += String(chunk);
    if (raw.length > 10_000) throw new Error('body too large');
  }
  const value: unknown = JSON.parse(raw || '{}');
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('body must be a JSON object');
  return value as Record<string, unknown>;
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { pathname } = new URL(req.url ?? '/', `http://${host}`);
  const route = `${req.method} ${pathname}`;
  if (route === 'GET /health') return send(res, 200, { ok: true, ui, defect });
  if (route === 'GET /') return send(res, 200, page());
  if (route === 'GET /api/products') return send(res, 200, { products: listed.map(p => ({ ...p, available: true })) });

  if (route === 'POST /api/quote') {
    const lines = readLines((await readJson(req)).items);
    if (!lines) return send(res, 400, { error: 'Invalid cart' });
    return send(res, 200, {
      lines: lines.map(l => ({
        ...l,
        name: catalogue.find(p => p.id === l.product)?.name ?? l.product,
        lineCents: l.quantity * priceOf(l.product),
      })),
      totalCents: totalOf(lines),
    });
  }

  if (route === 'POST /api/orders') {
    const body = await readJson(req);
    const lines = readLines(body.items);
    if (!lines) {
      audit(req, { status: 422, reason: 'invalid cart', body });
      return send(res, 422, { error: 'Your cart is empty.' });
    }
    if (!validEmail(body.email)) {
      audit(req, { status: 422, reason: 'invalid email', body });
      return send(res, 422, { error: 'Enter a valid email address.' });
    }
    const order: Order = { id: `order-${++lastOrder}`, email: body.email, lines, totalCents: totalOf(lines) };
    const saved = defect !== 'unsaved-order';
    if (saved) orders.set(order.id, order);
    audit(req, { status: 201, saved, order });
    return send(res, 201, { id: order.id });
  }

  const orderId = /^GET \/api\/orders\/([\w-]+)$/.exec(route)?.[1];
  if (orderId !== undefined) {
    const order = orders.get(orderId);
    return order ? send(res, 200, { id: order.id, lines: order.lines, totalCents: order.totalCents }) : send(res, 404, { error: 'Order not found' });
  }
  return send(res, 404, { error: 'Not found' });
}

http
  .createServer((req, res) => {
    handle(req, res).catch((error: unknown) => send(res, 400, { error: error instanceof Error ? error.message : String(error) }));
  })
  .listen(port, host, () => console.log(`Demo shop (ui=${ui}, defect=${defect}) on http://${host}:${port}`));
