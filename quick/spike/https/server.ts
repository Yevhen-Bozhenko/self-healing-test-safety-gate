// Spike only: a tiny HTTPS app with a self-signed certificate (as many local dev setups have) and a JSON API.
import https from 'node:https';
import { createIdentity } from '../../cert.js';

const id = createIdentity();
const page = `<!doctype html><title>Stock</title><h1>Stock</h1><p id="count">loading</p><ul id="items"></ul>
<script>
fetch('/api/stock').then(r => r.json()).then(s => {
  document.querySelector('#count').textContent = s.count + ' in stock';
  document.querySelector('#items').innerHTML = s.items.map(i => '<li>' + i + '</li>').join('');
}).catch(() => { document.querySelector('#count').textContent = 'error'; });
</script>`;
https.createServer({ key: id.key, cert: id.certFor('localhost') }, (req, res) => {
  if (req.url === '/api/stock') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ count: 3, items: ['pen', 'ink', 'pad'] }));
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(page);
}).listen(4183, 'localhost');
