/**
 * An HTTP/HTTPS proxy with one port per Playwright parallel slot (TEST_PARALLEL_INDEX), so every request it sees is
 * known to come from one worker. HTTPS is decrypted with quick/cert.ts. It records every request and, when a fault is
 * active, changes the JSON answers of exactly one endpoint.
 */
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { createIdentity, type Identity } from './cert.js';
import { endpointOf, mutate, redactUrl, type QuickFault } from './faults.js';

export interface ProxyEvent {
  /** Time the request reached the proxy (ms since epoch). */
  t: number;
  slot: number;
  method: string;
  /** Query values replaced by … (redactUrl): never the full URL. */
  url: string;
  endpoint: string;
  status?: number;
  /** A JSON answer to fetch/XHR: the kind of response a fault can change. */
  json: boolean;
  /** Set when the active fault changed this answer. */
  delivered?: { fault: QuickFault; change: string };
  error?: string;
}

export interface ActiveFault {
  endpoint: string;
  fault: QuickFault;
}

export interface Proxy {
  ports: number[];
  spki: string;
  /** Events since the last take(); clears the buffer. */
  take(): ProxyEvent[];
  /** Up to SAMPLES JSON answers per endpoint, to decide which faults can apply. */
  samples: Map<string, { status: number; body: unknown }[]>;
  setFault(fault: ActiveFault | undefined): void;
  close(): Promise<void>;
}

const HOP_BY_HOP = ['proxy-connection', 'proxy-authorization', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer'];
const SAMPLES = 20;
const isLoopback = (host: string) => host === 'localhost' || host === '::1' || host === '[::1]' || host.startsWith('127.');

function decode(buffer: Buffer, encoding: string | undefined): Buffer {
  switch ((encoding ?? '').toLowerCase()) {
    case 'gzip': case 'x-gzip': return zlib.gunzipSync(buffer);
    case 'deflate': return zlib.inflateSync(buffer);
    case 'br': return zlib.brotliDecompressSync(buffer);
    case 'zstd': return (zlib as unknown as { zstdDecompressSync(b: Buffer): Buffer }).zstdDecompressSync(buffer);
    default: return buffer;
  }
}

export async function startProxy(slots: number): Promise<Proxy> {
  const identity: Identity = createIdentity();
  const contexts = new Map<string, tls.SecureContext>();
  const contextFor = (host: string) => {
    let ctx = contexts.get(host);
    if (!ctx) contexts.set(host, (ctx = tls.createSecureContext({ key: identity.key, cert: identity.certFor(host) })));
    return ctx;
  };
  let events: ProxyEvent[] = [];
  let active: ActiveFault | undefined;
  const samples = new Map<string, { status: number; body: unknown }[]>();
  const sampled = (endpoint: string) => (samples.get(endpoint)?.length ?? 0) >= SAMPLES;

  const handle = (slot: number) => (req: IncomingMessage, res: ServerResponse) => {
    const secure0 = (req.socket as tls.TLSSocket).encrypted === true;
    let url: URL;
    try {
      url = secure0 ? new URL(req.url ?? '/', `https://${req.headers.host ?? (req.socket as tls.TLSSocket & { servername?: string }).servername}`) : new URL(req.url ?? '');
    } catch {
      res.writeHead(400).end('Safety Gate Quick Mode proxy: not a proxy request');
      return;
    }
    // Only the redacted URL is kept: it goes to requests.jsonl, attribution.json and, for a failed request, the report.
    const event: ProxyEvent = { t: Date.now(), slot, method: req.method ?? 'GET', url: redactUrl(url.href), endpoint: endpointOf(req.method ?? 'GET', url.href), json: false };
    events.push(event);
    const dest = String(req.headers['sec-fetch-dest'] ?? 'empty');
    if (active?.fault === 'http-500' && active.endpoint === event.endpoint && dest === 'empty') {
      // The request never reaches the app, as when the server fails before doing anything. Forwarding it and only
      // replacing the answer would still save, delete or change the data, so the app could look unaffected.
      const origin = req.headers.origin;
      const body = Buffer.from(JSON.stringify({ error: 'Safety Gate Quick Mode fault: http-500' }));
      event.status = 500;
      event.json = true;
      event.delivered = { fault: 'http-500', change: 'answered 500 without reaching the server' };
      res.writeHead(500, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(body.length),
        ...(origin ? { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', vary: 'Origin' } : {}),
      });
      req.resume();
      res.end(body);
      return;
    }
    const headers = { ...req.headers };
    for (const h of HOP_BY_HOP) delete headers[h];
    const secure = url.protocol === 'https:';
    const upstream = (secure ? https : http).request(
      {
        host: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port || (secure ? 443 : 80),
        method: req.method,
        path: url.pathname + url.search,
        headers,
        // No keep-alive to the app: a server that closes an idle connection just as it is reused makes the request fail
        // ("socket hang up"), where a browser would have retried. Seen with json-server.
        agent: false,
        // Local dev servers often use their own certificates; the browser never sees this connection.
        rejectUnauthorized: !isLoopback(url.hostname),
      },
      answer => {
        const status = answer.statusCode ?? 502;
        event.status = status;
        const outHeaders = { ...answer.headers };
        for (const h of HOP_BY_HOP) delete outHeaders[h];
        const json = /\bjson\b/i.test(String(answer.headers['content-type'] ?? '')) && dest === 'empty';
        event.json = json;
        const fault = json && active?.endpoint === event.endpoint && active.fault !== 'http-500' ? active.fault : undefined;
        if (!json || (!fault && sampled(event.endpoint))) {
          res.writeHead(status, outHeaders);
          answer.pipe(res);
          return;
        }
        const chunks: Buffer[] = [];
        answer.on('data', (c: Buffer) => chunks.push(c));
        answer.on('error', () => res.destroy());
        answer.on('end', () => {
          const raw = Buffer.concat(chunks);
          let body: unknown;
          try {
            body = JSON.parse(decode(raw, answer.headers['content-encoding'] as string | undefined).toString('utf8'));
          } catch {
            body = undefined;
          }
          if (body !== undefined && !fault && !sampled(event.endpoint)) samples.set(event.endpoint, [...(samples.get(event.endpoint) ?? []), { status, body }]);
          const change = fault && body !== undefined ? mutate(fault, status, body) : undefined;
          if (!change) {
            res.writeHead(status, outHeaders);
            res.end(raw);
            return;
          }
          event.delivered = { fault: fault!, change: change.change };
          const text = Buffer.from(JSON.stringify(change.body));
          delete outHeaders['content-encoding'];
          delete outHeaders['etag'];
          outHeaders['content-length'] = String(text.length);
          res.writeHead(change.status, outHeaders);
          res.end(text);
        });
      },
    );
    upstream.on('error', error => {
      event.error = error.message;
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
      res.end(`Safety Gate Quick Mode proxy: ${error.message}`);
    });
    req.pipe(upstream);
  };

  /** WebSocket and other upgrades: passed through unchanged (and not recorded). */
  const upgrade = (req: IncomingMessage, socket: net.Socket, head: Buffer) => {
    const url = (req.socket as tls.TLSSocket).encrypted === true ? new URL(req.url ?? '/', `https://${req.headers.host}`) : new URL(req.url ?? '');
    const secure = url.protocol === 'https:' || url.protocol === 'wss:';
    const port = Number(url.port || (secure ? 443 : 80));
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const target = secure ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: !isLoopback(host) }) : net.connect(port, host);
    target.once(secure ? 'secureConnect' : 'connect', () => {
      const lines = [`${req.method} ${url.pathname}${url.search} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        if (!/^proxy-/i.test(req.rawHeaders[i]!)) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      target.write(lines.join('\r\n') + '\r\n\r\n');
      target.write(head);
      socket.pipe(target).pipe(socket);
    });
    target.on('error', () => socket.destroy());
    socket.on('error', () => target.destroy());
  };

  const servers: http.Server[] = [];
  const ports: number[] = [];
  for (let slot = 0; slot < slots; slot++) {
    const server = http.createServer(handle(slot));
    server.keepAliveTimeout = 30_000;
    server.on('upgrade', upgrade);
    const secureServer = https.createServer(
      { key: identity.key, cert: identity.certFor('localhost'), SNICallback: (name, done) => done(null, contextFor(name)) },
      handle(slot),
    );
    secureServer.keepAliveTimeout = 30_000;
    secureServer.on('upgrade', upgrade);
    secureServer.on('tlsClientError', () => undefined);
    await new Promise<void>(resolve => secureServer.listen(0, '127.0.0.1', () => resolve()));
    const securePort = (secureServer.address() as net.AddressInfo).port;
    servers.push(secureServer);
    server.on('connect', (req: IncomingMessage, socket: net.Socket, head: Buffer) => {
      const target = req.url ?? '';
      const [host = '', port = '443'] = target.startsWith('[') ? [target.slice(0, target.indexOf(']') + 1), target.split(']:')[1]] : target.split(':');
      socket.on('error', () => undefined);
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      const start = (first: Buffer) => {
        // `first` was read off the socket, so it is written to the next hop explicitly; the socket stays paused until
        // it is piped. (Wrapping the socket in a TLSSocket here would lose these bytes: TLS reads from the native handle.)
        socket.pause();
        const tlsHello = first[0] === 0x16;
        // TLS goes to this slot's own HTTPS server, which decrypts it with a certificate for the requested host.
        const next = tlsHello
          ? net.connect(securePort, '127.0.0.1')
          : net.connect(Number(port), host.replace(/^\[|\]$/g, ''));
        next.once('connect', () => {
          next.write(first);
          socket.pipe(next).pipe(socket);
        });
        next.on('error', () => socket.destroy());
        socket.on('close', () => next.destroy());
      };
      if (head.length) start(head);
      else socket.once('data', start);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    servers.push(server);
    ports.push((server.address() as net.AddressInfo).port);
  }

  return {
    ports,
    spki: identity.spki,
    samples,
    take() {
      const out = events;
      events = [];
      return out;
    },
    setFault(fault) {
      active = fault;
    },
    async close() {
      await Promise.all(servers.map(s => new Promise<void>(resolve => {
        s.closeAllConnections();
        s.close(() => resolve());
      })));
    },
  };
}
