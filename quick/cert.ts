/**
 * A self-signed certificate per host, all sharing one P-256 key, so the proxy can decrypt HTTPS without installing
 * anything in a certificate store. Chromium is told to trust exactly this key (--ignore-certificate-errors-spki-list),
 * and nothing else. Node has no API to create X.509 certificates, so this writes the DER by hand (RFC 5280).
 */
import crypto from 'node:crypto';
import net from 'node:net';

const tlv = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  const n = body.length;
  const len = n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]);
  return Buffer.concat([Buffer.from([tag]), len, body]);
};
const seq = (...parts: Buffer[]) => tlv(0x30, ...parts);
const set = (...parts: Buffer[]) => tlv(0x31, ...parts);
const oid = (dotted: string): Buffer => {
  const [a = 0, b = 0, ...rest] = dotted.split('.').map(Number);
  const bytes = [40 * a + b];
  for (const value of rest) {
    const chunk = [value & 0x7f];
    for (let v = value >> 7; v > 0; v >>= 7) chunk.unshift((v & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
};
const utf8 = (s: string) => tlv(0x0c, Buffer.from(s, 'utf8'));
const time = (d: Date) => tlv(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'));
const name = (cn: string) => seq(set(seq(oid('2.5.4.3'), utf8(cn))));

const ECDSA_SHA256 = seq(oid('1.2.840.10045.4.3.2'));

export interface Identity {
  /** base64 SHA-256 of the key's SubjectPublicKeyInfo: the value for --ignore-certificate-errors-spki-list. */
  spki: string;
  key: string;
  certFor(host: string): string;
}

export function createIdentity(): Identity {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const cache = new Map<string, string>();
  const certFor = (host: string): string => {
    const cached = cache.get(host);
    if (cached) return cached;
    const ipVersion = net.isIP(host);
    const san = ipVersion
      ? tlv(0x87, ipVersion === 4 ? Buffer.from(host.split('.').map(Number)) : ipv6Bytes(host))
      : tlv(0x82, Buffer.from(host, 'ascii'));
    const now = Date.now();
    const tbs = seq(
      tlv(0xa0, tlv(0x02, Buffer.from([2]))),
      tlv(0x02, Buffer.concat([Buffer.from([0x01]), crypto.randomBytes(15)])),
      ECDSA_SHA256,
      name('Safety Gate Quick Mode'),
      seq(time(new Date(now - 86_400_000)), time(new Date(now + 7 * 86_400_000))),
      name(host),
      spkiDer,
      tlv(0xa3, seq(seq(oid('2.5.29.17'), tlv(0x04, seq(san))))),
    );
    const signature = crypto.sign('sha256', tbs, { key: privateKey, dsaEncoding: 'der' });
    const der = seq(tbs, ECDSA_SHA256, tlv(0x03, Buffer.from([0]), signature));
    const lines = der.toString('base64').match(/.{1,64}/g) ?? [];
    const pem = `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
    cache.set(host, pem);
    return pem;
  };
  return {
    spki: crypto.createHash('sha256').update(spkiDer).digest('base64'),
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    certFor,
  };
}

function ipv6Bytes(host: string): Buffer {
  const [head = '', tail = ''] = host.replace(/^\[|\]$/g, '').split('::');
  const parse = (s: string) => (s ? s.split(':').map(h => parseInt(h, 16)) : []);
  const a = parse(head);
  const b = parse(tail);
  const groups = [...a, ...Array<number>(8 - a.length - b.length).fill(0), ...b];
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => out.writeUInt16BE(g, i * 2));
  return out;
}
