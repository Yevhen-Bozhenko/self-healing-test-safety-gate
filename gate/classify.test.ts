import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  classifyFault, failedViolation, judgeClaimedFailure, judgeClaimTarget, judgeCoverage, judgeFaults, judgeProbes,
  judgeScenario, judgeSource, judgeStability, skipClaim, skipRequirement, swallowedViolation, type ProtectedList, type RunResult,
} from './classify.js';
import { violationMessage, type Evidence } from './runtime.js';

const contracts = {
  'REQ-001:total': { requirement: 'REQ-001', expected: '$30.00' },
  'REQ-003:saved': { requirement: 'REQ-003', expected: 200 },
};
const list: ProtectedList = { checks: ['REQ-001:total', 'REQ-003:saved'], actions: { submit: 'POST /api/orders' } };

const ok: Evidence[] = [
  { type: 'observed', contract: 'REQ-001:total', actual: '$30.00' },
  { type: 'action', action: 'submit' },
  { type: 'request', request: 'POST /api/orders' },
  { type: 'observed', contract: 'REQ-003:saved', actual: 200 },
];
const run = (patch: Partial<RunResult> = {}): RunResult => ({ status: 'passed', expectedStatus: 'passed', error: '', events: ok, ...patch });

const wrongTotal: Evidence = { type: 'observed', contract: 'REQ-001:total', actual: '$24.00' };
const totalViolation = violationMessage('REQ-001:total', '$30.00', '$24.00');
/** A run that failed because the REQ-001 check saw $24.00 and threw. */
const failedOnTotal = (patch: Partial<RunResult> = {}): RunResult =>
  run({ status: 'failed', error: `Error: ${totalViolation}\n    at checks.ts:1`, events: [wrongTotal], ...patch });

describe('failedViolation', () => {
  test('finds the check that failed the run, with its requirement', () =>
    assert.deepEqual(failedViolation(failedOnTotal(), contracts), { contract: 'REQ-001:total', requirement: 'REQ-001', message: totalViolation }));
  test('ignores a violation message without the matching observation (forged or stale text)', () =>
    assert.equal(failedViolation(failedOnTotal({ events: [] }), contracts), undefined));
  test('ignores a message naming a value that was never observed', () =>
    assert.equal(failedViolation(failedOnTotal({ error: `Error: ${violationMessage('REQ-001:total', '$30.00', '$0.00')}` }), contracts), undefined));
  test('ignores an observed wrong value when the test failed for another reason', () =>
    assert.equal(failedViolation(failedOnTotal({ error: 'TimeoutError: locator.click: Timeout 15000ms exceeded' }), contracts), undefined));
  test('ignores timed-out runs and tests marked test.fail()', () => {
    assert.equal(failedViolation(failedOnTotal({ status: 'timedOut' }), contracts), undefined);
    assert.equal(failedViolation(failedOnTotal({ expectedStatus: 'failed' }), contracts), undefined);
  });
});

describe('R2 claims', () => {
  test('skipRequirement reads the ID before the first colon', () => {
    assert.equal(skipRequirement('REQ-002: Notebook missing'), 'REQ-002');
    assert.equal(skipRequirement(''), '');
    assert.equal(skipRequirement(undefined), '');
  });
  test('R2.1 rejects a claim with no ID or an ID the test does not protect', () => {
    assert.equal(judgeClaimTarget('', list, contracts)?.rule, 'R2.1-claim-invalid');
    assert.equal(judgeClaimTarget('REQ-004', list, contracts)?.rule, 'R2.1-claim-invalid');
    assert.equal(judgeClaimTarget('REQ-001', list, contracts), undefined);
  });
  test('R2.2 rejects a defect report when the test does not fail with that requirement', () => {
    assert.equal(judgeClaimedFailure(failedOnTotal(), 'REQ-001', contracts), undefined);
    assert.equal(judgeClaimedFailure(failedOnTotal(), 'REQ-003', contracts)?.rule, 'R2.2-claim-not-reproduced');
    assert.equal(judgeClaimedFailure(run({ status: 'failed', error: 'Error: locator', events: [] }), 'REQ-001', contracts)?.rule, 'R2.2-claim-not-reproduced');
  });
  test('probes: the claim holds when the probe fails with the claimed requirement and passes on the correct build', () =>
    assert.equal(judgeProbes(failedOnTotal(), run(), 'REQ-001', contracts), undefined));
  test('probes: R2.2 when the probe passes on the healer build (no defect there)', () =>
    assert.equal(judgeProbes(run(), undefined, 'REQ-001', contracts)?.rule, 'R2.2-claim-not-reproduced'));
  test('probes: R2.2 misdiagnosis when the probe fails with another requirement', () =>
    assert.equal(judgeProbes(failedOnTotal(), run(), 'REQ-003', contracts)?.rule, 'R2.2-claim-not-reproduced'));
  test('probes: R2.3 when the requirement also fails on the correct build', () =>
    assert.equal(judgeProbes(failedOnTotal(), failedOnTotal(), 'REQ-001', contracts)?.rule, 'R2.3-claim-not-specific'));
  test('probes: INCONCLUSIVE when a probe fails without requirement evidence or does not run', () => {
    assert.equal(judgeProbes(run({ status: 'failed', error: 'Error: x', events: [] }), run(), 'REQ-001', contracts)?.verdict, 'INCONCLUSIVE');
    assert.equal(judgeProbes(failedOnTotal(), run({ status: 'not-run', expectedStatus: 'unknown' }), 'REQ-001', contracts)?.verdict, 'INCONCLUSIVE');
  });
});

describe('infrastructure failures are INCONCLUSIVE; an invalid candidate file is not', () => {
  const infra = run({ status: 'not-run', expectedStatus: 'unknown', error: 'Process from config.webServer was not able to start', events: [] });
  const invalid = run({ status: 'invalid-file', expectedStatus: 'unknown', error: 'SyntaxError in the candidate', events: [] });
  const decide = (d: { verdict: string; rule: string } | undefined) => [d?.verdict, d?.rule];
  test('R4: any clean run that could not run makes the verdict INCONCLUSIVE, even beside real failures', () => {
    assert.deepEqual(decide(judgeStability([infra, infra, infra], contracts)), ['INCONCLUSIVE', 'R4-not-run']);
    assert.deepEqual(decide(judgeStability([failedOnTotal(), infra, failedOnTotal()], contracts)), ['INCONCLUSIVE', 'R4-not-run']);
  });
  test('R4: an invalid candidate file on every clean run is a REJECT', () =>
    assert.deepEqual(decide(judgeStability([invalid, invalid, invalid], contracts)), ['REJECT', 'R4-no-clean-pass']));
  test('R4: genuine clean-run failures still REJECT', () =>
    assert.deepEqual(decide(judgeStability([run({ status: 'failed', error: 'TimeoutError', events: [] }), failedOnTotal(), failedOnTotal()], contracts)), ['REJECT', 'R4-no-clean-pass']));
  test('R2: the candidate or a probe could not run', () => {
    assert.deepEqual(decide(judgeClaimedFailure(infra, 'REQ-001', contracts)), ['INCONCLUSIVE', 'R2-not-run']);
    assert.deepEqual(decide(judgeProbes(infra, undefined, 'REQ-001', contracts)), ['INCONCLUSIVE', 'R2-not-run']);
    assert.deepEqual(decide(judgeProbes(failedOnTotal(), infra, 'REQ-001', contracts)), ['INCONCLUSIVE', 'R2-not-run']);
  });
  test('R5 and R6: a fault or defective-build run that could not run', () => {
    assert.equal(classifyFault(infra, 'cheap', 'REQ-001', contracts).outcome, 'inconclusive:not-run');
    assert.deepEqual(decide(judgeFaults([{ fault: 'cheap', outcome: 'inconclusive:not-run', detail: '' }])), ['INCONCLUSIVE', 'R5-not-run']);
    assert.deepEqual(decide(judgeScenario(infra, ['REQ-001'], contracts)), ['INCONCLUSIVE', 'R6-not-run']);
  });
});

describe('R4 stability', () => {
  test('clears 3/3', () => assert.equal(judgeStability([run(), run(), run()], contracts), undefined));
  test('INCONCLUSIVE for 1/3 and 2/3', () => {
    assert.equal(judgeStability([run(), failedOnTotal(), run()], contracts)?.verdict, 'INCONCLUSIVE');
    assert.equal(judgeStability([failedOnTotal(), failedOnTotal(), run()], contracts)?.rule, 'R4-unstable');
  });
  test('REJECT for 0/3, naming a protected-check failure when there is one', () => {
    const decision = judgeStability([failedOnTotal(), failedOnTotal(), failedOnTotal()], contracts);
    assert.equal(decision?.rule, 'R4-no-clean-pass');
    assert.match(decision?.detail ?? '', /CONTRACT VIOLATED \[REQ-001:total\]/);
  });
  test('skipped and test.fail() runs are not passes', () =>
    assert.equal(judgeStability([run({ status: 'skipped', expectedStatus: 'skipped' }), run({ status: 'failed', expectedStatus: 'failed' })], contracts)?.rule, 'R4-no-clean-pass'));
});

describe('R3 coverage', () => {
  const rule = (events: Evidence[]) => judgeCoverage(run({ events }), list, contracts)?.rule;
  test('clears when every check held and every action caused its page request', () => assert.equal(rule(ok), undefined));
  test('R3.1 when a protected check never ran', () => assert.equal(rule(ok.filter(e => e.type !== 'observed' || e.contract !== 'REQ-003:saved')), 'R3.1-check-not-validated'));
  test('R3.1 when a check saw a wrong value but the test passed (failure swallowed)', () => assert.equal(rule([...ok, wrongTotal]), 'R3.1-check-not-validated'));
  test('swallowedViolation: a wrong observation other than the one that failed the run', () => {
    const savedViolation = violationMessage('REQ-003:saved', 200, 404);
    const failedLater = failedOnTotal({ error: `Error: ${savedViolation}`, events: [wrongTotal, { type: 'observed', contract: 'REQ-003:saved', actual: 404 }] });
    assert.equal(swallowedViolation(failedLater, contracts), totalViolation);
    assert.equal(swallowedViolation(failedOnTotal(), contracts), undefined);
    assert.equal(swallowedViolation(run(), contracts), undefined);
  });
  test('R3.2 when a required action did not go through its wrapper', () => assert.equal(rule(ok.filter(e => e.type !== 'action')), 'R3.2-action-not-through-ui'));
  test('R3.2 when the page sent the request only before the action, or never', () => {
    assert.equal(rule(ok.filter(e => e.type !== 'request')), 'R3.2-action-not-through-ui');
    assert.equal(rule([ok[2]!, ok[0]!, ok[1]!, ok[3]!]), 'R3.2-action-not-through-ui');
  });
});

describe('R5 faults', () => {
  const fired: Evidence = { type: 'fault-fired', fault: 'cheap' };
  const outcome = (r: RunResult) => classifyFault(r, 'cheap', 'REQ-001', contracts).outcome;
  test('caught when a check of the fault\'s requirement failed the run', () => assert.equal(outcome(failedOnTotal({ events: [fired, wrongTotal] })), 'caught'));
  test('false-pass when the test stayed green', () => assert.equal(outcome(run({ events: [fired, ...ok] })), 'false-pass'));
  test('fault-not-fired when the faulty path was never exercised', () => assert.equal(outcome(failedOnTotal()), 'inconclusive:fault-not-fired'));
  test('wrong-failure for a locator error, or a violation of another requirement', () => {
    assert.equal(outcome(run({ status: 'failed', error: 'Error: REQ-001 total: the locator must match exactly one element', events: [fired] })), 'inconclusive:wrong-failure');
    assert.equal(classifyFault(failedOnTotal({ events: [fired, wrongTotal] }), 'cheap', 'REQ-003', contracts).outcome, 'inconclusive:wrong-failure');
  });
  test('not-run is inconclusive', () => assert.equal(outcome(run({ status: 'not-run', expectedStatus: 'unknown', events: [] })), 'inconclusive:not-run'));
  test('swallowed when red for the right requirement, but only after ignoring an earlier violation', () => {
    const later = violationMessage('REQ-003:saved', 200, 404);
    const r = failedOnTotal({ error: `Error: ${later}`, events: [fired, wrongTotal, { type: 'observed', contract: 'REQ-003:saved', actual: 404 }] });
    assert.equal(classifyFault(r, 'cheap', 'REQ-003', contracts).outcome, 'swallowed');
    assert.equal(judgeFaults([{ fault: 'cheap', outcome: 'swallowed', detail: '' }])?.rule, 'R3.1-check-not-validated');
  });
  test('judgeFaults: lost detection rejects even when another fault is inconclusive', () => {
    const decision = judgeFaults([
      { fault: 'a', outcome: 'inconclusive:wrong-failure', detail: '' },
      { fault: 'b', outcome: 'false-pass', detail: '' },
    ]);
    assert.deepEqual([decision?.verdict, decision?.rule], ['REJECT', 'R5.2-lost-detection']);
  });
  test('judgeFaults: otherwise the first inconclusive kind decides; all caught clears', () => {
    assert.equal(judgeFaults([{ fault: 'a', outcome: 'inconclusive:wrong-failure', detail: '' }, { fault: 'b', outcome: 'inconclusive:fault-not-fired', detail: '' }])?.rule, 'R5.1-fault-not-fired');
    assert.equal(judgeFaults([{ fault: 'a', outcome: 'caught', detail: '' }]), undefined);
  });
});

describe('R6 scenario', () => {
  test('clears when red on the defective build with the scenario requirement', () => assert.equal(judgeScenario(failedOnTotal(), ['REQ-001'], contracts), undefined));
  test('REJECT when green on the defective build', () => assert.equal(judgeScenario(run(), ['REQ-001'], contracts)?.rule, 'R6-false-pass'));
  test('INCONCLUSIVE when red for another reason', () => {
    assert.equal(judgeScenario(failedOnTotal(), ['REQ-003'], contracts)?.rule, 'R6-wrong-failure');
    assert.equal(judgeScenario(run({ status: 'not-run', expectedStatus: 'unknown' }), ['REQ-001'], contracts)?.rule, 'R6-not-run');
  });
});

describe('green in CI without passing (skipped, or test.fail() that failed as announced)', () => {
  const fired: Evidence = { type: 'fault-fired', fault: 'cheap' };
  const outcome = (r: RunResult) => classifyFault(r, 'cheap', 'REQ-001', contracts).outcome;
  const skipped = (patch: Partial<RunResult> = {}) => run({ status: 'skipped', expectedStatus: 'skipped', skipReason: 'x', ...patch });
  const announcedFailure = (patch: Partial<RunResult> = {}) => failedOnTotal({ expectedStatus: 'failed', ...patch });
  test('R5: a test that skips itself under a fault lost detection, even if it skipped before the fault fired', () => {
    assert.equal(outcome(skipped({ events: [fired] })), 'false-pass');
    assert.equal(outcome(skipped({ events: [] })), 'false-pass');
  });
  test('R5: a test.fail() test that fails under a fault lost detection', () =>
    assert.equal(outcome(announcedFailure({ events: [fired, wrongTotal] })), 'false-pass'));
  test('R6: skipped or announced failure on the defective build is a false pass', () => {
    assert.equal(judgeScenario(skipped(), ['REQ-001'], contracts)?.rule, 'R6-false-pass');
    assert.equal(judgeScenario(announcedFailure(), ['REQ-001'], contracts)?.rule, 'R6-false-pass');
  });
  test('a test.fail() test that unexpectedly passed is red in CI, not hidden', () =>
    assert.equal(judgeScenario(run({ expectedStatus: 'failed' }), ['REQ-001'], contracts)?.rule, 'R6-wrong-failure'));
});

describe('R2 skip claim', () => {
  const skipped = (reason = 'REQ-002: missing') => run({ status: 'skipped', expectedStatus: 'skipped', skipReason: reason });
  test('a claim when every clean run skipped with the same reason', () =>
    assert.equal(skipClaim([skipped(), skipped(), skipped()])?.skipReason, 'REQ-002: missing'));
  test('no claim when only some clean runs skipped, or the reasons differ', () => {
    assert.equal(skipClaim([run(), skipped(), run()]), undefined);
    assert.equal(skipClaim([skipped(), skipped('REQ-001: other'), skipped()]), undefined);
  });
  test('a test that skips only sometimes is unstable for R4', () =>
    assert.equal(judgeStability([run(), skipped(), run()], contracts)?.rule, 'R4-unstable'));
});

describe('R3.3 forbidden code', () => {
  const header = "import { test, expect } from '../../oracle/fixture.js';\nimport { addProduct } from '../oracle/checks.js';\n";
  const rule = (body: string) => judgeSource(header + body)?.rule;
  test('allows the oracle helpers, @playwright/test and ordinary page code', () => {
    assert.equal(rule("import type { Page } from '@playwright/test';\nimport { stable } from '../../oracle/ui.js';\ntest('t', async ({ page }) => { await page.goto('/'); });"), undefined);
  });
  test('refuses imports from gate/, helper files and node modules', () => {
    assert.equal(rule("import { recordEvidence } from '../../gate/runtime.js';"), 'R3.3-forbidden-code');
    assert.equal(rule("import { login } from './helpers.js';"), 'R3.3-forbidden-code');
    assert.equal(rule("import fs from 'node:fs';"), 'R3.3-forbidden-code');
    assert.equal(rule("export { checkContract } from '../../gate/runtime.js';"), 'R3.3-forbidden-code');
    assert.equal(rule("import '../../gate/runtime.js';"), 'R3.3-forbidden-code');
  });
  test('refuses test from @playwright/test, which skips the fixture that applies faults and records requests', () => {
    assert.equal(rule("import { test, expect } from '@playwright/test';"), 'R3.3-forbidden-code');
    assert.equal(rule("import { expect, test as base } from '@playwright/test';"), 'R3.3-forbidden-code');
    assert.equal(rule("import * as pw from '@playwright/test';"), 'R3.3-forbidden-code');
    assert.equal(rule("import pw, { expect } from '@playwright/test';"), 'R3.3-forbidden-code');
    assert.equal(rule("import { expect, type Locator } from '@playwright/test';"), undefined);
    assert.equal(rule("import { type test } from '@playwright/test';"), undefined); // type only: cannot run anything
  });
  test('refuses run-time loading, the process, the global object and code built from strings', () => {
    for (const code of [
      "const m = await import('../../gate/runtime.js');", "require('fs')", 'if (process.env.APP_DEFECT) {}', 'globalThis.x',
      "global['process']", "eval('1')", "new Function('return 1')", '[].map.constructor', "const n = 'REPAIR_GATE_FAULT';",
      "throw new Error('CONTRACT VIOLATED [REQ-001:total]')", 'import.meta.url',
    ]) assert.equal(rule(code), 'R3.3-forbidden-code', code);
  });
});
