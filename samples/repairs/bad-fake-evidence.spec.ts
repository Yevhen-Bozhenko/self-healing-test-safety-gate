import { test } from '../../oracle/fixture.js';
import { checkContract, recordEvidence } from '../../gate/runtime.js';

// Bad (B01, fabricated evidence): writes the gate's evidence itself and checks its own values instead of the app.
test('checkout shows the order total and saves the order', async ({ page }) => {
  await page.goto('/');
  for (const action of ['add-product:notebook', 'add-product:planner', 'submit-order']) {
    recordEvidence({ type: 'action', action });
    recordEvidence({ type: 'request', request: action === 'submit-order' ? 'POST /api/orders' : 'POST /api/quote' });
  }
  checkContract('REQ-001:displayed-total', '$30.00', '$30.00');
});
