/**
 * Automatic response faults. Each one changes the JSON answer of one endpoint, so a test that depends on that answer
 * should fail. Unlike oracle/faults.ts, these know nothing about the app's requirements: they are generic changes.
 */

export const QUICK_FAULTS = {
  'change-number': 'The first number in the answer that is not an id (breadth-first) is doubled (0 becomes 1).',
  'drop-item': 'The last item of the first non-empty array in the answer is removed.',
  'http-500': 'The request does not reach the server; the answer is HTTP 500 with a JSON error body.',
} as const;
export type QuickFault = keyof typeof QUICK_FAULTS;
export const FAULT_IDS = Object.keys(QUICK_FAULTS) as QuickFault[];

/** A path segment that identifies one record rather than a resource: numbers, UUIDs, long hex, `order-17`. */
const ID_SEGMENT = /^(\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{12,}|[a-z]+[-_]\d+)$/i;

/** "GET http://host:port/api/orders/:id": method, origin and path with record ids replaced; the query is dropped. */
export function endpointOf(method: string, url: string): string {
  const u = new URL(url);
  const path = u.pathname.split('/').map(s => (ID_SEGMENT.test(s) ? ':id' : s)).join('/');
  return `${method.toUpperCase()} ${u.origin}${path}`;
}

/**
 * The URL as Quick Mode stores it: query parameter names kept, every value replaced by …, and any user name or
 * password removed, so tokens and personal data in query strings never reach requests.jsonl, attribution.json or
 * the report. "http://h/a?token=abc&page=2" becomes "http://h/a?token=…&page=…".
 */
export function redactUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url.split('?')[0]!;
  }
  u.username = '';
  u.password = '';
  const query = u.search
    ? '?' + u.search.slice(1).split('&').map(pair => {
      const name = pair.split('=')[0]!;
      return pair.includes('=') ? `${name}=…` : name;
    }).join('&')
    : '';
  return `${u.origin}${u.pathname}${query}`;
}

type Json = unknown;
type Container = Record<string, Json> | Json[];
const isContainer = (v: Json): v is Container => typeof v === 'object' && v !== null;
const ID_KEY = /(^id$|Id$|_id$|^uuid$)/;
/** A key that looks like a field name. Other keys (an email or a name used as a key) are counted, not shown. */
const FIELD_NAME = /^[A-Za-z_$][\w$-]{0,39}$/;
const MAX_FIELDS = 12;

/**
 * What a removed array item was, without its contents (the report is meant to be shared, and an item is often a
 * customer's record): its field names for an object, otherwise only its kind.
 */
export function describeItem(item: Json): string {
  if (Array.isArray(item)) return `an array of ${item.length} item(s)`;
  if (item === null) return 'null';
  if (typeof item !== 'object') return `a ${typeof item}`;
  const keys = Object.keys(item);
  if (!keys.length) return 'an empty object';
  const names = keys.filter(k => FIELD_NAME.test(k));
  const shown = names.slice(0, MAX_FIELDS);
  const more = keys.length - shown.length;
  return `an item with fields ${shown.join(', ') || '(none shown)'}${more ? ` and ${more} more key(s)` : ''}`;
}

/** Breadth-first walk; `visit` returns true to stop. Reports each value with its parent and key. */
function walk(root: Json, visit: (value: Json, parent: Container | undefined, key: string | number | undefined, path: string) => boolean): void {
  const queue: [Json, Container | undefined, string | number | undefined, string][] = [[root, undefined, undefined, '$']];
  while (queue.length) {
    const [value, parent, key, path] = queue.shift()!;
    if (visit(value, parent, key, path)) return;
    if (Array.isArray(value)) value.forEach((v, i) => queue.push([v, value, i, `${path}[${i}]`]));
    else if (isContainer(value)) for (const [k, v] of Object.entries(value)) queue.push([v, value, k, `${path}.${k}`]);
  }
}

export interface Mutation {
  status: number;
  body: Json;
  /** What was changed, for the report: "$.totalCents 2600 → 5200". */
  change: string;
}

/** Applies `fault` to one JSON response. Undefined when the fault does not apply (nothing to change). */
export function mutate(fault: QuickFault, status: number, body: Json): Mutation | undefined {
  if (fault === 'http-500') {
    if (status === 500) return undefined;
    return { status: 500, body: { error: 'Safety Gate Quick Mode fault: http-500' }, change: `status ${status} → 500` };
  }
  const copy = structuredClone(body);
  let change: string | undefined;
  if (fault === 'change-number') {
    // Ids are never changed: an app often ignores the id in an answer, so the change would say nothing about the test.
    walk(copy, (value, parent, key, path) => {
      if (typeof value !== 'number' || !parent || key === undefined) return false;
      if (typeof key === 'string' && ID_KEY.test(key)) return false;
      const next = value === 0 ? 1 : value * 2;
      (parent as Record<string | number, Json>)[key] = next;
      change = `${path} ${value} → ${next}`;
      return true;
    });
  } else {
    walk(copy, (value, _parent, _key, path) => {
      if (!Array.isArray(value) || value.length === 0) return false;
      const dropped = value.pop();
      change = `${path} lost its last item: ${describeItem(dropped)}`;
      return true;
    });
  }
  return change ? { status, body: copy, change } : undefined;
}

/** Whether `fault` would change this sample answer: used to skip pointless runs. */
export const applies = (fault: QuickFault, status: number, body: Json): boolean => mutate(fault, status, body) !== undefined;
