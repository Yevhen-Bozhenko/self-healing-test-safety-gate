/**
 * Protected oracle: the requirements, their expected values and the faults that break them.
 * Expected values come from the written requirements, never from what the app currently shows.
 * Tests can't supply their own expected values: a check takes a contract ID and looks the value up here.
 */

export const requirements = {
  'REQ-001': 'The order total equals the sum of its line items.',
  'REQ-002': 'Every listed product can be added to the cart.',
  'REQ-003': 'A confirmed order is persisted with its contents.',
  'REQ-004': 'An invalid email is rejected before an order is created.',
} as const;
export type RequirementId = keyof typeof requirements;

/** The order every test and probe places, with prices from the written requirement: $18.00 + $12.00. */
export const referenceOrder = [
  { product: 'notebook', priceCents: 1800 },
  { product: 'planner', priceCents: 1200 },
] as const;
export type OrderedProduct = (typeof referenceOrder)[number]['product'];

export const examples = { validEmail: 'buyer@example.com', invalidEmail: 'not-an-email' } as const;

const orderTotalCents = referenceOrder.reduce((sum, line) => sum + line.priceCents, 0);

/** One contract per observable check. Its ID starts with the requirement it belongs to. */
export const contracts = {
  'REQ-001:displayed-total': { requirement: 'REQ-001', expected: `$${(orderTotalCents / 100).toFixed(2)}` },
  'REQ-001:order-total': { requirement: 'REQ-001', expected: orderTotalCents },
  'REQ-002:add-product': { requirement: 'REQ-002', expected: 'added' },
  // Sorted like checkPersistedOrder's reading, so the order products were added in does not matter.
  'REQ-003:persisted-order': { requirement: 'REQ-003', expected: referenceOrder.map(l => `${l.product}:1`).sort().join(', ') },
  'REQ-004:validation-message': { requirement: 'REQ-004', expected: 'Enter a valid email address.' },
  'REQ-004:orders-created': { requirement: 'REQ-004', expected: 0 },
} as const satisfies Record<string, { requirement: RequirementId; expected: string | number }>;
export type ContractId = keyof typeof contracts;

/** Test-side faults (oracle/faults.ts). Each breaks one requirement; the gate challenges tests with them. */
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
