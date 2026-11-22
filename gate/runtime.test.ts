import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkContract, violationMessage } from './runtime.js';

// Pinned literally, not built with violationMessage(): the check and the classifier share that function,
// so a change to its format must fail here instead of silently changing both sides.
test('the violation message format is fixed', () => {
  assert.equal(violationMessage('REQ-001:displayed-total', '$30.00', '$24.00'), 'CONTRACT VIOLATED [REQ-001:displayed-total]: expected "$30.00", received "$24.00"');
  assert.equal(violationMessage('REQ-003:status', 200, 404), 'CONTRACT VIOLATED [REQ-003:status]: expected 200, received 404');
});

test('checkContract throws exactly that message, and only on a wrong value', () => {
  assert.doesNotThrow(() => checkContract('REQ-001:displayed-total', '$30.00', '$30.00'));
  assert.throws(() => checkContract('REQ-001:displayed-total', '$30.00', '$24.00'), {
    message: 'CONTRACT VIOLATED [REQ-001:displayed-total]: expected "$30.00", received "$24.00"',
  });
});
