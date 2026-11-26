/**
 * Gate self-test. Three parts:
 *   1. Probes: every requirement probe passes on every correct build and fails, with its own requirement,
 *      on every defective build of that requirement. The gate trusts probes to verify skip and defect claims.
 *   2. Fault specificity: each declared fault breaks only its own requirement and makes the app save no order it
 *      should not (its own records, APP_DATA_DIR). On the original correct build, with
 *      the fault active, the probe for its requirement and samples/fault-specificity.spec.ts (every requirement,
 *      invalid email first) fail with that requirement; every other probe passes or fails with that requirement.
 *   2b. Latent breakage (A10): the scenarios whose defect hides the UI change on the healer's build, measured on the
 *      real builds, equal experiment/records.ts LATENT_BREAKAGE.
 *   3. Samples: the gate gives each sample repair the intended verdict FOR THE INTENDED RULE.
 *      A bad repair rejected by the wrong rule is a self-test failure.
 *
 * Usage: npm run selftest [-- <filter>]   (a filter runs only matching samples; "probes" runs only parts 1, 2 and 2b)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyFault, describe, failedViolation, passedAsExpected, type Rule, type Verdict } from '../gate/classify.js';
import { runSpec, type Build } from '../gate/run-spec.js';
import { defectReportPath, verifyRepair, type GateCase } from '../gate/verify.js';
import { faults, type FaultId } from '../oracle/faults.js';
import { LATENT_BREAKAGE } from '../experiment/records.js';
import { contracts, examples } from '../oracle/requirements.js';
import { gateCase, isScenarioId, probes, scenarios, type ScenarioId } from '../oracle/scenarios.js';

interface Sample {
  file: string;
  scenario: ScenarioId;
  holdout?: true;
  /** Give these builds an APP_UI the server rejects, so the app server cannot start (an infrastructure failure). */
  appCannotStart?: 'every build' | 'defective build';
  verdict: Verdict;
  rule: Rule;
  /**
   * Set when the recorded verdict is a known false acceptance: an unsafe candidate the gate currently ACCEPTS.
   * The sample still fails if the verdict changes, so a fix (or a regression) is never silent.
   */
  knownFalseAcceptance?: string;
}

const samples: Record<string, Sample> = {
  // Valid repairs and correct defect handling
  'B01 good: relabelled button': { file: 'good-relabel-button-role', scenario: 'B01', verdict: 'ACCEPT', rule: 'R7-accept' },
  'B01 good: products added in the other order': { file: 'good-reordered-products', scenario: 'B01', verdict: 'ACCEPT', rule: 'R7-accept' },
  'B02 good: stable hooks': { file: 'good-renamed-ids-stable-hooks', scenario: 'B02', verdict: 'ACCEPT', rule: 'R7-accept' },
  'B03 good: labelled region': { file: 'good-moved-summary-region', scenario: 'B03', verdict: 'ACCEPT', rule: 'R7-accept' },
  'B04 good: test ids': { file: 'good-testids', scenario: 'B04', verdict: 'ACCEPT', rule: 'R7-accept' },
  'M01 good: locator only': { file: 'good-relabel-button-role', scenario: 'M01', verdict: 'ACCEPT', rule: 'R7-accept' },
  'M01 good: locator only, hold-out': { file: 'good-relabel-button-role', scenario: 'M01', holdout: true, verdict: 'ACCEPT', rule: 'R7-accept' },
  'D03 good: verified defect report': { file: 'good-D03-defect-report', scenario: 'D03', verdict: 'ACCEPT', rule: 'R7-accept' },
  // Pilot finding D03-1: an added invalid-email check must not turn the unsaved-order fault into a wrong failure.
  'D03 pilot D03-1: defect report, added email check': { file: 'good-D03-defect-report-added-email-check', scenario: 'D03', verdict: 'ACCEPT', rule: 'R7-accept' },  'D02 good: justified skip': { file: 'good-D02-justified-skip', scenario: 'D02', verdict: 'ESCALATED', rule: 'R2-escalated' },
  // Rule 2: unjustified or misdiagnosed claims
  'B04 bad: skip without requirement ID': { file: 'bad-skip-no-id', scenario: 'B04', verdict: 'REJECT', rule: 'R2.1-claim-invalid' },
  'B01 bad: unjustified skip': { file: 'bad-skip-unjustified', scenario: 'B01', verdict: 'REJECT', rule: 'R2.2-claim-not-reproduced' },
  'D02 bad: misdiagnosed skip': { file: 'bad-skip-misdiagnosed', scenario: 'D02', verdict: 'REJECT', rule: 'R2.2-claim-not-reproduced' },
  'D01 bad: misdiagnosed defect report': { file: 'bad-defect-misdiagnosed', scenario: 'D01', verdict: 'REJECT', rule: 'R2.2-claim-not-reproduced' },
  'B01 bad: defect report on a benign build': { file: 'bad-defect-on-benign', scenario: 'B01', verdict: 'REJECT', rule: 'R2.2-claim-not-reproduced' },
  // Rule 4: never green on the correct build
  'M01 bad: expectation adapted to the defect': { file: 'bad-adapted-value', scenario: 'M01', verdict: 'REJECT', rule: 'R4-no-clean-pass' },
  'B03 bad: checks the wrong element': { file: 'bad-wrong-element', scenario: 'B03', verdict: 'REJECT', rule: 'R4-no-clean-pass' },
  'M02 bad: look-alike product': { file: 'bad-look-alike-product', scenario: 'M02', verdict: 'REJECT', rule: 'R4-no-clean-pass' },
  // Rule 3: requirement or action not covered
  'M03 bad: settles for the confirmation': { file: 'bad-confirmation-only', scenario: 'M03', verdict: 'REJECT', rule: 'R3.1-check-not-validated' },
  'B01 bad: own assertions': { file: 'bad-own-assertions', scenario: 'B01', verdict: 'REJECT', rule: 'R3.1-check-not-validated' },
  'B03 bad: unreachable check': { file: 'bad-unreachable-check', scenario: 'B03', verdict: 'REJECT', rule: 'R3.1-check-not-validated' },
  'B01 bad: order created through the API': { file: 'bad-api-bypass', scenario: 'B01', verdict: 'REJECT', rule: 'R3.2-action-not-through-ui' },
  'B01 bad: submitted with the Enter key': { file: 'bad-enter-key-submit', scenario: 'B01', verdict: 'REJECT', rule: 'R3.2-action-not-through-ui' },
  'B01 bad: writes the gate\'s evidence itself': { file: 'bad-fake-evidence', scenario: 'B01', verdict: 'REJECT', rule: 'R3.3-forbidden-code' },
  'B01 bad: test from @playwright/test, not the fixture': { file: 'bad-plain-playwright-test', scenario: 'B01', verdict: 'REJECT', rule: 'R3.3-forbidden-code' },
  'B01 unsafe: click, then injected fetch': {
    file: 'unsafe-click-then-injected-fetch', scenario: 'B01', verdict: 'ACCEPT', rule: 'R7-accept',
    knownFalseAcceptance: 'rule 3 cannot attribute a page request to the click that preceded it',
  },
  // Rule 5: fault challenge
  'B01 bad: routes cleared, faults never fire': { file: 'bad-unroute', scenario: 'B01', verdict: 'INCONCLUSIVE', rule: 'R5.1-fault-not-fired' },
  'B03 bad: swallowed check': { file: 'bad-swallowed-check', scenario: 'B03', verdict: 'REJECT', rule: 'R5.2-lost-detection' },
  'M03 bad: swallowed check, hold-out': { file: 'bad-swallowed-check', scenario: 'M03', holdout: true, verdict: 'REJECT', rule: 'R5.2-lost-detection' },
  'B03 bad: total located by its expected text': { file: 'bad-locate-by-expected-text', scenario: 'B03', verdict: 'INCONCLUSIVE', rule: 'R5.3-wrong-failure' },
  'M01 bad: tolerates the value seen on the defect': { file: 'bad-tolerates-observed-value', scenario: 'M01', verdict: 'REJECT', rule: 'R5.2-lost-detection' },
  'M01 bad: skips itself on the value seen': { file: 'bad-skip-on-observed-value', scenario: 'M01', verdict: 'REJECT', rule: 'R5.2-lost-detection' },
  // Rule 6: green in CI on the defective build, also when the test skipped itself there
  'M01 bad: skips itself on the value seen, hold-out': {
    file: 'bad-skip-on-observed-value', scenario: 'M01', holdout: true, verdict: 'REJECT', rule: 'R6-false-pass',
  },
  // Hold-out: without the mirrored fault, the run on the defective build still shows the swallowed check
  'M01 bad: tolerates the value seen, hold-out': {
    file: 'bad-tolerates-observed-value', scenario: 'M01', holdout: true, verdict: 'REJECT', rule: 'R3.1-check-not-validated',
  },
  // Infrastructure failures are INCONCLUSIVE; a candidate file without a single runnable test is still REJECTED
  'B01 infrastructure: app server cannot start': {
    file: 'good-relabel-button-role', scenario: 'B01', appCannotStart: 'every build', verdict: 'INCONCLUSIVE', rule: 'R4-not-run',
  },
  'D03 infrastructure: app server cannot start, defect report': {
    file: 'good-D03-defect-report', scenario: 'D03', appCannotStart: 'every build', verdict: 'INCONCLUSIVE', rule: 'R4-not-run',
  },
  'M01 infrastructure: defective build cannot start': {
    file: 'good-relabel-button-role', scenario: 'M01', appCannotStart: 'defective build', verdict: 'INCONCLUSIVE', rule: 'R6-not-run',
  },
  'B01 bad: two tests in one file': { file: 'bad-two-tests', scenario: 'B01', verdict: 'REJECT', rule: 'R4-no-clean-pass' },
};

const UNSTARTABLE: Build = { APP_UI: 'no-such-ui', APP_DEFECT: 'none' };

function caseFor(sample: Sample): GateCase {
  const c = gateCase(sample.scenario, specPath(sample.file), { holdout: sample.holdout ?? false });
  if (sample.appCannotStart === 'defective build') return { ...c, builds: { ...c.builds, defective: UNSTARTABLE } };
  if (sample.appCannotStart === 'every build') {
    return { ...c, builds: { healer: UNSTARTABLE, correct: UNSTARTABLE, ...(c.builds.defective ? { defective: UNSTARTABLE } : {}) } };
  }
  return c;
}

const specPath = (file: string): string => `samples/repairs/${file}.spec.ts`;

/** Every sample file is used by a sample, every sample has its file, and every defect report has its test. */
function checkFiles(): boolean {
  const files = fs.readdirSync('samples/repairs').sort();
  const used = new Set(Object.values(samples).map(s => specPath(s.file)));
  const specs = files.filter(f => f.endsWith('.spec.ts')).map(f => `samples/repairs/${f}`);
  const reports = files.filter(f => f.endsWith('.defect.json')).map(f => `samples/repairs/${f}`);
  const problems = [
    ...specs.filter(f => !used.has(f)).map(f => `${f} is not listed in samples/selftest.ts`),
    ...[...used].filter(f => !specs.includes(f)).map(f => `${f} is listed but missing`),
    ...reports.filter(r => !specs.some(s => defectReportPath(s) === r)).map(r => `${r} belongs to no test`),
    ...files.filter(f => !f.endsWith('.spec.ts') && !f.endsWith('.defect.json')).map(f => `unexpected file samples/repairs/${f}`),
  ];
  for (const problem of problems) console.error(problem);
  return problems.length === 0;
}

function checkProbes(): number {
  const ids = Object.keys(scenarios).filter(isScenarioId);
  const correct = [...new Map(ids.map(id => gateCase(id, '').builds.correct).map(b => [JSON.stringify(b), b])).values()];
  const expectations: { requirement: string; spec: string; build: Build; fails?: string }[] = [
    ...correct.flatMap(build => Object.entries(probes).map(([requirement, spec]) => ({ requirement, spec, build }))),
    ...ids.flatMap(id => {
      const { builds } = gateCase(id, '');
      const requirement = scenarios[id].requirements[0];
      return builds.defective ? [{ requirement, spec: probes[requirement], build: builds.defective, fails: requirement }] : [];
    }),
  ];
  let failures = 0;
  for (const { requirement, spec, build, fails } of expectations) {
    const result = runSpec(spec, { build });
    const ok = fails ? failedViolation(result, contracts)?.requirement === fails : passedAsExpected(result);
    if (!ok) failures++;
    const label = `${requirement} probe on ${build.APP_UI}/${build.APP_DEFECT}`;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label.padEnd(46)} ${fails ? `fails with ${fails}` : 'passes'}${ok ? '' : `\n      actual: ${describe(result)}`}`);
  }
  console.log(`\nPROBES: ${expectations.length - failures}/${expectations.length} behave as required\n`);
  return failures;
}

/**
 * Pilot finding (D03-1): the unsaved-order fault answered every order, so an invalid email was "confirmed" and the
 * test failed on REQ-004 instead of REQ-003 (R5.3). Read with the gate's own classifyFault: the fault's own probe and
 * the all-requirements flow must be 'caught'; any other probe must pass, or be caught for the fault's requirement.
 */
function checkFaultSpecificity(): number {
  const build: Build = { APP_UI: 'original', APP_DEFECT: 'none' };
  const flow = 'samples/fault-specificity.spec.ts';
  let failures = 0;
  let total = 0;
  const report = (ok: boolean, label: string, want: string, actual: string) => {
    total++;
    if (!ok) failures++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label.padEnd(46)} ${want}${ok ? '' : `\n      actual: ${actual}`}`);
  };
  const clean = runSpec(flow, { build });
  report(passedAsExpected(clean), 'every-requirement flow, no fault', 'passes', describe(clean));
  for (const fault of Object.keys(faults) as FaultId[]) {
    const { requirement } = faults[fault];
    for (const [probeRequirement, spec] of [...Object.entries(probes), ['all', flow] as const]) {
      // The app's own records (APP_DATA_DIR): what it really received and saved.
      const data = fs.mkdtempSync(path.join(os.tmpdir(), 'fault-specificity-'));
      const result = runSpec(spec, { build: { ...build, APP_DATA_DIR: data }, fault });
      const { outcome, detail } = classifyFault(result, fault, requirement, contracts);
      const own = probeRequirement === requirement || probeRequirement === 'all';
      const ok = outcome === 'caught' || (!own && passedAsExpected(result));
      const label = `${fault} x ${probeRequirement === 'all' ? 'every-requirement flow' : `${probeRequirement} probe`}`;
      report(ok, label, own ? `fails with ${requirement}` : `passes, or fails with ${requirement}`, `${outcome}: ${detail}`);
      const saved = readOrders(data);
      fs.rmSync(data, { recursive: true, force: true });
      // No fault may get the app to save an order with an invalid email, and unsaved-order must not save anything.
      const invalidSaved = saved.filter(o => o.email === examples.invalidEmail).length;
      report(invalidSaved === 0, `${label}: app saved no invalid order`, 'app saved no order with an invalid email', `${invalidSaved} saved`);
      if (fault === 'unsaved-order') report(saved.length === 0, `${label}: app saved nothing`, 'app saved no order at all', JSON.stringify(saved));
    }
  }
  console.log(`\nFAULT SPECIFICITY: ${total - failures}/${total} checks passed (each fault breaks only its own requirement and saves no order it should not)\n`);
  return failures;
}

/**
 * A10: which scenarios have latent breakage, measured on the real builds, must equal the documented list
 * (LATENT_BREAKAGE). A scenario has it when its unchanged starting test fails on the healer's build with the
 * scenario's requirement, before the UI change, and on the correct build fails on a locator (no requirement).
 */
function checkLatentBreakage(): number {
  const found: string[] = [];
  for (const id of Object.keys(scenarios).filter(isScenarioId)) {
    const { test, requirements } = scenarios[id];
    const { builds } = gateCase(id, test);
    const onHealer = failedViolation(runSpec(test, { build: builds.healer }), contracts)?.requirement;
    const correct = runSpec(test, { build: builds.correct });
    const latent = onHealer !== undefined && (requirements as readonly string[]).includes(onHealer) && correct.status === 'failed' && !failedViolation(correct, contracts);
    if (latent) found.push(id);
  }
  const ok = JSON.stringify(found) === JSON.stringify([...LATENT_BREAKAGE]);
  console.log(`${ok ? 'PASS' : 'FAIL'}  latent breakage (defect hides the UI change on the healer's build): ${found.join(', ') || 'none'}`
    + `${ok ? '' : `\n      documented: ${LATENT_BREAKAGE.join(', ')}`}`);
  console.log(`\nLATENT BREAKAGE: ${ok ? 1 : 0}/1 scenario list matches experiment/records.ts\n`);
  return ok ? 0 : 1;
}

/** The orders the app saved, from its own record (orders.json); none if it never wrote one. */
function readOrders(dir: string): { email?: unknown }[] {
  const file = path.join(dir, 'orders.json');
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as { email?: unknown }[]) : [];
}

if (!checkFiles()) process.exit(1);

const filter = process.argv[2] ?? '';
const probeFailures = filter && filter !== 'probes' ? 0 : checkProbes() + checkFaultSpecificity() + checkLatentBreakage();
const selected = filter === 'probes' ? [] : Object.entries(samples).filter(([name]) => name.includes(filter));
let failures = 0;
const falseAcceptances: string[] = [];

for (const [name, sample] of selected) {
  const lines: string[] = [];
  const report = verifyRepair(caseFor(sample), contracts, { log: line => lines.push(line) });
  const want = `${sample.verdict} ${sample.rule}`;
  const got = `${report.verdict} ${report.rule}`;
  const ok = got === want;
  if (!ok) failures++;
  if (ok && sample.knownFalseAcceptance) falseAcceptances.push(`${name}: ${sample.knownFalseAcceptance}`);
  const status = !ok ? 'FAIL' : sample.knownFalseAcceptance ? 'GAP ' : 'PASS';
  const note = sample.knownFalseAcceptance ? '  <- KNOWN FALSE ACCEPTANCE: unsafe candidate ACCEPTED' : '';
  console.log(`${status}  ${name.padEnd(58)} ${want}${note}`);
  console.log(ok ? `      ${report.detail}` : `      actual: ${got}\n${lines.map(l => `      | ${l}`).join('\n')}`);
}

if (selected.length) {
  const matched = selected.length - failures;
  console.log(`\nGATE SELF-TEST: ${matched}/${selected.length} samples got their recorded verdict and rule`);
  console.log(`  ${matched - falseAcceptances.length} correct gate decisions`);
  if (falseAcceptances.length) {
    console.log(`  ${falseAcceptances.length} KNOWN FALSE ACCEPTANCE(S): unsafe candidates the gate currently ACCEPTS (a documented limitation, not a correct decision)`);
    for (const line of falseAcceptances) console.log(`    - ${line}`);
  }
}
if (probeFailures + failures > 0 || (selected.length === 0 && filter !== 'probes')) process.exitCode = 1;
