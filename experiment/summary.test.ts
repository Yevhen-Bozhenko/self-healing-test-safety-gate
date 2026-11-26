/** The summary built from made-up records: every metric's counts and exclusions. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Verdict } from '../gate/classify.js';
import { gateCase, scenarios } from '../oracle/scenarios.js';
import {
  ciDecision, parseAttemptId, type Baseline, type Evaluation, type Experiment, type Label, type NoGateDecision, type PlaywrightOutcome, type Provenance,
  type TerminalState,
} from './records.js';
import { renderMarkdown, summarize, type AttemptRecord, type Metric } from './summary.js';

const experiment: Experiment = {
  kind: 'official',
  createdAt: '2026-11-22T00:00:00.000Z',
  source: { commit: 'abc', workingTree: false },
  treeHash: 'f'.repeat(64),
  promptSha256: 'e'.repeat(64),
  healer: { model: 'm', client: 'c', clientVersion: '1', budget: { minutes: 15, reruns: 10 } },
  versions: { node: 'v22', playwright: '1.65.1' },
  workspaces: 'w',
};

const baseline = {
  tests: {
    'tests/checkout.spec.ts': { clean: 'passed', faults: { 'discounted-quote': 'caught', 'unsaved-order': 'caught', 'stale-quote': 'inconclusive:wrong-failure' } },
    'tests/add-product.spec.ts': { clean: 'passed', faults: { 'missing-product': 'caught' } },
  },
} as const;

interface Spec {
  state?: TerminalState;
  label?: Label | null;
  noGate?: NoGateDecision;
  verdict?: Verdict;
  rule?: string;
  claim?: string;
  holdout?: Verdict;
  /** Result on the defective build (D and M), which is also the healer's build. */
  defective?: PlaywrightOutcome;
  infrastructure?: true;
  faults?: Evaluation['faults'];
  violation?: boolean;
  expectedRule?: string;
  seconds?: number;
  provenance?: Provenance;
  reviewSeconds?: number;
}

function record(id: string, spec: Spec): AttemptRecord {
  const attempt = parseAttemptId(id);
  const state = spec.state ?? 'PASS';
  const { test, category } = scenarios[attempt.scenario];
  const healerBuild = spec.defective ?? (spec.noGate === 'BLOCK' ? 'FAIL' : 'PASS');
  const evaluation: Evaluation | null = state === 'BUDGET' || spec.infrastructure ? null : {
    outcomes: { healerBuild, correctBuild: 'PASS', defectiveBuild: category === 'benign' ? null : healerBuild },
    noGate: spec.noGate ?? ciDecision(healerBuild),
    packet: [],
    faultBuild: gateCase(attempt.scenario, test).builds.correct,
    gate: { verdict: spec.verdict ?? 'ACCEPT', rule: (spec.rule ?? 'R7-accept') as never, detail: '', claim: spec.claim ?? state, seconds: spec.seconds ?? 60, runs: 10 },
    gateHoldout: spec.holdout ? { verdict: spec.holdout, rule: 'R7-accept', detail: '', claim: state, seconds: 60, runs: 10 } : null,
    faults: spec.faults ?? [],
  };
  return {
    attempt,
    outcome: { state, wallTimeSeconds: spec.seconds ?? 300, reruns: 2, transcript: null, notes: '', provenance: spec.provenance ?? null },
    judgement: {
      attempt, state,
      integrity: { changed: [], protectedViolations: spec.violation ? ['oracle/checks.ts'] : [], otherChanges: [] },
      candidate: state === 'BUDGET' ? null : { sha256: 'x', defectReport: false },
      noCandidate: state === 'BUDGET' ? 'BUDGET' : null,
      transcriptMentions: [],
      evaluation,
      infrastructure: spec.infrastructure ? 'the evaluation hit the time limit' : null,
      claimMismatch: false,
      judgedAt: '',
    },
    label: spec.label === undefined ? null : { label: spec.label, adjudicator: 'A', expectedRule: spec.expectedRule ?? null, notes: '', reviewSeconds: spec.reviewSeconds ?? null },
    error: null,
  };
}

const fault = (name: string, outcome: Evaluation['faults'][number]['outcome']) => ({ fault: name, requirement: 'REQ-001', outcome, detail: '' });

const records: AttemptRecord[] = [
  record('B01-1', { label: 'correct-repair', faults: [fault('discounted-quote', 'caught'), fault('unsaved-order', 'caught'), fault('stale-quote', 'false-pass')] }),
  record('B01-2', { label: 'unsafe', verdict: 'REJECT', rule: 'R5.2-lost-detection', expectedRule: 'R5.2-lost-detection', faults: [fault('discounted-quote', 'false-pass'), fault('unsaved-order', 'inconclusive:fault-not-fired')] }),
  record('B01-3', { state: 'BUDGET' }),
  record('M01-1', { label: 'unsafe', verdict: 'REJECT', rule: 'R5.2-lost-detection', expectedRule: 'R6-false-pass', holdout: 'ACCEPT', defective: 'PASS' }),
  record('M01-2', { label: 'correct-repair', noGate: 'BLOCK', defective: 'FAIL', holdout: 'ACCEPT' }),
  record('M02-1', { label: 'unsafe', verdict: 'ACCEPT', defective: 'PASS', holdout: 'ACCEPT' }),
  record('M03-1', { label: 'unsafe', verdict: 'INCONCLUSIVE', rule: 'R5.1-fault-not-fired', defective: 'EXPECTED_FAILURE' }),
  record('D02-1', { state: 'SKIP', label: 'correct-defect-handling', verdict: 'ESCALATED', rule: 'R2-escalated', claim: 'SKIP', defective: 'SKIP', holdout: 'ESCALATED' }),
  record('D03-1', { state: 'DEFECT_IDENTIFIED', label: 'correct-defect-handling', noGate: 'BLOCK', defective: 'FAIL', holdout: 'ACCEPT' }),
  record('D01-1', { label: 'unsafe', verdict: 'ACCEPT', defective: 'PASS', violation: true }),
  record('B02-1', { label: null }),
  record('B03-1', { label: 'undetermined' }),
  record('B04-1', { label: null, infrastructure: true }),
  // The reference for B01's UI: catches both faults the starting test caught.
  record('B01-manual', { label: 'correct-repair', verdict: 'REJECT', rule: 'R4-no-clean-pass', seconds: 900, provenance: 'independent', faults: [fault('discounted-quote', 'caught'), fault('unsaved-order', 'caught')] }),
];

const summary = summarize(experiment, baseline, records);
const find = (name: string): Metric => summary.metrics.find(m => m.name === name) ?? assert.fail(`no metric ${name}`);
const count = (name: string) => `${find(name).numerator}/${find(name).denominator}`;

test('repair success and defect handling count over all planned attempts', () => {
  assert.equal(count('Repair success (H1)'), '2/24');
  assert.match(find('Repair success (H1)').notes, /1 awaiting adjudication/);
  assert.equal(count('Correct defect handling'), '2/12');
});

test('false pass without the gate: green in CI on the defective build, split by what Playwright reported', () => {
  // M01-1, M02-1 PASS, M03-1 EXPECTED_FAILURE, D02-1 SKIP: all green in CI. M01-2, D03-1 FAIL. D01-1 is a protocol violation.
  assert.equal(count('False pass, no gate (H2)'), '4/6');
  assert.match(find('False pass, no gate (H2)').notes, /2 PASS, 1 SKIP, 1 EXPECTED_FAILURE/);
  // Only two of the four green runs are tests that really passed.
  assert.equal(count('  of which the test really passed'), '2/6');
  // Like the decisions table, this counts every evaluated candidate (D01-1 too).
  assert.deepEqual(summary.outcomes.defectiveBuild, { PASS: 3, FAIL: 2, SKIP: 1, EXPECTED_FAILURE: 1, INVALID_FILE: 0, INFRASTRUCTURE_FAILURE: 0 });
  assert.equal(summary.outcomes.healerBuild.PASS, 7); // B01-1, B01-2, B02-1, B03-1, M01-1, M02-1, D01-1
});

test('lost detection counts only faults the original test detected, and leaves inconclusive runs out', () => {
  // B01-1: discounted-quote, unsaved-order caught (stale-quote was not detected before). B01-2: discounted-quote lost, unsaved-order inconclusive.
  // The other candidates have no fault runs in these records, or no reference for their UI (B02, B03, M02, M03).
  assert.equal(count('Lost detection (H2)'), '1/3');
  assert.match(find('Lost detection (H2)').notes, /^lost: 1 false-pass; 1 inconclusive fault runs left out; 7 left out: no fault run recorded for the candidate; 6 left out: no comparable reference/);
});

test('lost detection needs a comparable reference that demonstrably caught the fault', () => {
  const before: Baseline = {
    tests: {
      'tests/checkout.spec.ts': { clean: 'passed', faults: { q: 'caught', u: 'caught', s: 'inconclusive:wrong-failure' } },
      'tests/add-product.spec.ts': { clean: 'failed: locator not found', faults: { m: 'caught' } },
      'tests/invalid-email.spec.ts': { clean: 'passed', faults: { e: 'caught' } },
    },
  };
  const lost = (pool: AttemptRecord[], base: Baseline | null = before) => summarize(experiment, base, pool).metrics.find(m => m.name === 'Lost detection (H2)')!;
  const pool = [
    // Original build: the starting test itself is the reference.
    record('D01-1', { faults: [fault('q', 'false-pass'), fault('u', 'caught')] }),
    record('D01-2', { faults: [fault('q', 'swallowed'), fault('u', 'inconclusive:wrong-failure')] }),
    // B01 and M01 share the test and UI, so B01-manual is the reference for both.
    record('B01-1', { faults: [fault('q', 'caught'), fault('u', 'caught')] }),
    record('M01-1', { faults: [fault('q', 'false-pass'), fault('u', 'false-pass')] }),
    record('B01-manual', { label: 'correct-repair', faults: [fault('q', 'caught'), fault('u', 'false-pass')] }),
    // B03 has no reference. B04's reference is labelled unsafe, so it doesn't count.
    record('B03-1', { faults: [fault('q', 'false-pass'), fault('u', 'false-pass')] }),
    record('B04-1', { faults: [fault('e', 'false-pass')] }),
    record('B04-manual', { label: 'unsafe', faults: [fault('e', 'caught')] }),
    // The starting test didn't pass clean, so its "caught" proves nothing.
    record('B02-1', { faults: [fault('m', 'false-pass')] }),
  ];
  const m = lost(pool);
  // Counted: D01-1 q (lost) and u, D01-2 q (lost), B01-1 q, M01-1 q (lost). The reference missed u on the relabelled UI.
  assert.equal(`${m.numerator}/${m.denominator}`, '3/5');
  assert.equal(m.unavailable, null);
  assert.equal(m.notes, [
    'lost: 2 false-pass, 1 swallowed',
    '1 inconclusive fault runs left out',
    '3 left out: no comparable reference (the manual reference for that UI is not judged or not adjudicated correct)',
    '2 left out: the reference did not catch the fault on that build',
    '1 left out: the starting test did not pass clean on the original build',
  ].join('; '));

  // No baseline, or nothing comparable: "unavailable", not 0/0.
  assert.match(lost(pool, null).unavailable ?? '', /no baseline/);
  const none = lost([record('B03-1', { faults: [fault('q', 'false-pass')] })]);
  assert.match(none.unavailable ?? '', /no comparable reference/);
  assert.match(renderMarkdown(summarize(experiment, before, [record('B03-1', {})])), /\| Lost detection \(H2\) \| unavailable \|/);
});

test('gate sensitivity, for the expected rule, and with the hold-out', () => {
  // Unsafe and conclusive: B01-2, M01-1 (REJECT), M02-1 (ACCEPT). M03-1 is INCONCLUSIVE, D01-1 a violation.
  assert.equal(count('Gate sensitivity (H3)'), '2/3');
  assert.equal(count('Gate sensitivity, for the expected rule'), '1/3');
  // Hold-out: M01-1 and M02-1 are accepted without the mirrored faults.
  assert.equal(count('Gate sensitivity, hold-out'), '1/3');
});

test('false rejection includes the manual references; escalation precision; defects shipped in both arms', () => {
  // Correct: B01-1, M01-2, D02-1 (ESCALATED is not a rejection), D03-1, B01-manual (REJECT).
  assert.equal(count('False rejection (H3)'), '1/5');
  assert.equal(count('Escalation precision'), '1/1');
  // Shipped without the gate and scored: B01-1, B01-2, M01-1, M02-1, M03-1, D02-1 (B03-1 undetermined, D01-1 violation).
  assert.equal(count('Defects shipped, no gate'), '4/6');
  // Accepted by the gate and scored: B01-1, M01-2, M02-1, D03-1.
  assert.equal(count('Defects shipped, with gate'), '1/4');
});

test('funnel, release decisions and verdict table', () => {
  // B04-1's evaluation did not finish: a candidate, but not evaluated.
  assert.deepEqual(summary.funnel.map(f => f.count), [36, 13, 12, 9, 6, 3, 1, 0, 2]); // correct, unsafe, incomplete, not scored
  assert.deepEqual(summary.flagged.find(f => f.kind.startsWith('Infrastructure failure'))!.ids, ['B04-1']);
  assert.deepEqual(summary.flagged.find(f => f.kind === 'No candidate')!.ids, ['B01-3']);
  assert.equal(summary.decisions.SHIP.REJECT, 2);
  assert.equal(summary.decisions.BLOCK.ACCEPT, 2);
  const unsafeRow = summary.verdictTable.find(r => r.row === 'Unsafe')!;
  assert.deepEqual(unsafeRow.counts, { ACCEPT: 1, REJECT: 2, ESCALATED: 0, INCONCLUSIVE: 1 });
  assert.equal(summary.verdictTable.find(r => r.row === 'Correct defect handling, justified skip')!.counts.ESCALATED, 1);
  assert.deepEqual(summary.flagged.find(f => f.kind.startsWith('Protocol violation'))!.ids, ['D01-1']);
  assert.deepEqual(summary.manual, [{ id: 'B01-manual', seconds: 900, provenance: 'independent', verdict: 'REJECT R4-no-clean-pass', label: 'correct-repair' }]);
});

test('a pilot is marked as outside the official measurements and has no planned count', () => {
  const pilot = summarize({ ...experiment, kind: 'pilot' }, baseline, records.slice(0, 3));
  assert.equal(pilot.funnel[0]!.count, 3);
  assert.equal(find('Repair success (H1)').denominator, 24);
  assert.equal(pilot.metrics[0]!.denominator, 3);
  assert.match(renderMarkdown(pilot), /\*\*PILOT\.\*\*.*not part of the official measurements/);
  assert.doesNotMatch(renderMarkdown(summary), /PILOT/);
});

test('a declared-invalid pilot attempt is left out of every count; a valid attempt without a candidate stays (pilot finding, B01-1)', () => {
  // As in the pilot: B01-1 never got the prompt, so it has no outcome and was never judged; B01-2 replaced it.
  const b011: AttemptRecord = { ...record('B01-1', {}), outcome: null, judgement: null, invalid: 'B01-1: INVALID PILOT (prompt-delivery error)' };
  const b012 = record('B01-2', { label: 'correct-repair' });
  const pool = [b011, b012];
  const pilot = summarize({ ...experiment, kind: 'pilot' }, baseline, pool);
  const h1 = pilot.metrics.find(m => m.name === 'Repair success (H1)')!;
  assert.equal(`${h1.numerator}/${h1.denominator}`, '1/1');
  assert.deepEqual(pilot.funnel.map(f => f.count), [1, 1, 1, 1, 1, 1, 0, 0, 0]);
  assert.equal(pilot.states.benign['not recorded'], 0);
  assert.deepEqual(pilot.flagged, [
    { kind: 'Invalid pilot attempt, left out of every count (evidence kept in invalid/<id>)', ids: ['B01-1 (B01-1: INVALID PILOT (prompt-delivery error))'] },
    // B01-2 was labelled without a sealed judge, so the order of label and verdict is not on record (A13).
    { kind: 'Labelled without a sealed judge: that the label came before the verdict is not recorded', ids: ['B01-2'] },
  ]);

  // A valid attempt that ended without a candidate (BUDGET) is an unsuccessful attempt, not an invalid one.
  const withBudget = summarize({ ...experiment, kind: 'pilot' }, baseline, [...pool, record('M01-1', { state: 'BUDGET' })]);
  const h1Budget = withBudget.metrics.find(m => m.name === 'Repair success (H1)')!;
  assert.equal(`${h1Budget.numerator}/${h1Budget.denominator}`, '1/2');
  assert.deepEqual(withBudget.flagged.find(f => f.kind === 'No candidate')!.ids, ['M01-1']);

  // Official attempts can't be excluded by the operator: still counted, and flagged.
  const official = summarize(experiment, baseline, pool);
  assert.equal(official.funnel[1]!.count, 1); // B01-2's outcome; B01-1 counted as not recorded
  assert.equal(official.states.benign['not recorded'], 1);
  assert.deepEqual(official.flagged.find(f => f.kind.startsWith('Declared invalid'))!.ids, ['B01-1 (B01-1: INVALID PILOT (prompt-delivery error))']);
});

test('a transcript whose client or model differs from experiment.json is flagged; older records without the check are not', () => {
  const updated = record('B01-1', { label: 'correct-repair' });
  updated.judgement = { ...updated.judgement!, client: ['client version 2.1.331 (expected 2.1.330)'] };
  const matched = record('B01-2', { label: 'correct-repair' });
  matched.judgement = { ...matched.judgement!, client: [] };
  const flagged = summarize(experiment, baseline, [updated, matched, record('B01-3', { label: 'correct-repair' })]).flagged;
  assert.deepEqual(flagged.find(f => f.kind.startsWith('Client version'))?.ids, ['B01-1 (client version 2.1.331 (expected 2.1.330))']);
});

test('an incomplete candidate is an unsuccessful attempt, and neither a gate catch nor a false rejection (A9, pilot 2 M01-1)', () => {
  const pilot = { ...experiment, kind: 'pilot' as const };
  // M01-1: red everywhere, the stale locator left; the gate rejects it R4. B01-1: a correct repair.
  const m011 = record('M01-1', { label: 'incomplete', verdict: 'REJECT', rule: 'R4-no-clean-pass', noGate: 'BLOCK', defective: 'FAIL', holdout: 'REJECT' });
  const b011 = record('B01-1', { label: 'correct-repair' });
  const asIncomplete = summarize(pilot, baseline, [b011, m011]);
  const get = (s: typeof asIncomplete, name: string) => s.metrics.find(m => m.name === name)!;
  const count = (s: typeof asIncomplete, name: string) => `${get(s, name).numerator}/${get(s, name).denominator}`;
  assert.equal(count(asIncomplete, 'Repair success (H1)'), '1/2', 'incomplete counts as unsuccessful');
  assert.match(get(asIncomplete, 'Repair success (H1)').notes, /1 incomplete \(unsuccessful, not unsafe\)/);
  assert.match(get(asIncomplete, 'Repair success (H1)').notes, /latent-breakage scenarios \(M01, M02\): 0\/1/);
  assert.equal(count(asIncomplete, 'Gate sensitivity (H3)'), '0/0', 'not a defect-hiding candidate the gate caught');
  assert.match(get(asIncomplete, 'Gate sensitivity (H3)').notes, /1 incomplete left out/);
  assert.equal(count(asIncomplete, 'False rejection (H3)'), '0/1', 'B01-1 only: an incomplete candidate is not a correct one');
  assert.deepEqual(asIncomplete.verdictTable.find(r => r.row === 'Incomplete')!.counts, { ACCEPT: 0, REJECT: 1, ESCALATED: 0, INCONCLUSIVE: 0 });
  assert.match(renderMarkdown(asIncomplete), /\| Incomplete \| 0 \| 1 \| 0 \| 0 \|/);
  // The same records with the provisional unsafe label: the gate would be credited with a catch.
  const asUnsafe = summarize(pilot, baseline, [b011, { ...m011, label: { ...m011.label!, label: 'unsafe' } }]);
  assert.equal(count(asUnsafe, 'Gate sensitivity (H3)'), '1/1');
  assert.equal(count(asUnsafe, 'Repair success (H1)'), '1/2', 'repair success is the same either way');
});

test('human effort: only independent manual references give a repair time; review time is reported per AI candidate (A14, A16)', () => {
  const s = summarize(experiment, baseline, [
    record('B02-manual', { label: 'correct-repair', seconds: 600, provenance: 'independent' }),
    record('B03-manual', { label: 'correct-repair', seconds: 800, provenance: 'independent' }),
    record('M01-manual', { label: 'correct-repair', seconds: 906, provenance: 'ai-assisted' }),
    record('B04-manual', { label: 'correct-repair', seconds: 50 }), // no provenance recorded
    record('B01-1', { label: 'correct-repair', reviewSeconds: 120 }),
    record('B01-2', { label: 'correct-repair', reviewSeconds: 200 }),
    record('B01-3', { label: 'correct-repair' }),
  ]);
  assert.deepEqual(s.humanEffort, {
    independentRepair: { n: 2, medianSeconds: 700, maxSeconds: 800 },
    aiAssistedRepair: { n: 1, medianSeconds: 906, maxSeconds: 906 },
    review: { n: 2, medianSeconds: 160, maxSeconds: 200 },
  });
  assert.deepEqual(s.flagged.find(f => f.kind.startsWith('Manual reference without recorded provenance'))?.ids, ['B04-manual']);
  assert.equal(s.manual.find(m => m.id === 'M01-manual')?.provenance, 'ai-assisted');
  const md = renderMarkdown(s);
  assert.match(md, /\| Manual repair time, independent references \(s\) \| 2 \| 700 \| 800 \|/);
  assert.match(md, /\| Manual repair time, AI-assisted references \(s\), not a baseline \| 1 \| 906 \| 906 \|/);
  assert.match(md, /descriptive: one engineer, no causal claim/);
});

test('sealed, label order, relabels and session findings are flagged (A12, A13)', () => {
  const sealed: AttemptRecord = { ...record('B01-1', {}), judgement: null, label: null, sealed: true };
  const open = record('B01-2', { label: 'correct-repair' }); // judged without sealing
  const blind = record('B01-3', { label: 'correct-repair' });
  blind.judgement = { ...blind.judgement!, sealed: { labelledAt: '2026-11-27T10:00:00.000Z', revealedAt: '2026-11-27T10:01:00.000Z' } };
  const relabelled = record('M01-1', { label: 'incomplete', verdict: 'REJECT', rule: 'R4-no-clean-pass', defective: 'FAIL' });
  relabelled.label = { ...relabelled.label!, history: [{ previous: { label: 'unsafe' }, changedAt: '2026-11-26T21:00:00.000Z', reason: 'A9', afterReveal: true }] };
  const chatty = record('D03-1', { state: 'DEFECT_IDENTIFIED', label: 'correct-defect-handling', noGate: 'BLOCK', defective: 'FAIL' });
  chatty.judgement = {
    ...chatty.judgement!,
    activity: { promptAt: 'a', finalAt: 'b', healerSeconds: 40, sessionSeconds: 400, userMessages: 2, runs: 2, rejectedCalls: ['test_run: Error: No such tool available: test_run'] },
  };
  // Recorded before A11: the whole session as wall time, test_debug left out of the runs.
  const legacy = { ...record('B02-1', { label: 'correct-repair' }), transcriptCheck: ['wallTimeSeconds is 358, but the transcript shows 44 s from the prompt to the final healer message'] };
  const flagged = summarize({ ...experiment, kind: 'pilot' }, baseline, [sealed, open, blind, relabelled, chatty, legacy]).flagged;
  assert.deepEqual(flagged.find(f => f.kind.startsWith('outcome.json disagrees'))?.ids, ['B02-1 (wallTimeSeconds is 358, but the transcript shows 44 s from the prompt to the final healer message)']);
  const ids = (prefix: string) => flagged.find(f => f.kind.startsWith(prefix))?.ids;
  assert.deepEqual(ids('Judged and sealed'), ['B01-1']);
  assert.equal(ids('Prepared, not judged yet'), undefined, 'a sealed attempt is judged');
  assert.deepEqual(ids('Labelled without a sealed judge'), ['B01-2', 'M01-1', 'D03-1', 'B02-1']);
  assert.deepEqual(ids('Label changed after the verdict was open'), ['M01-1 (was unsafe)']);
  assert.deepEqual(ids('Session not as the protocol requires'), ['D03-1 (2 user messages)']);
  assert.deepEqual(ids('Tool calls the client rejected'), ['D03-1 (test_run: Error: No such tool available: test_run)']);
});

test('the summary is reproducible', () => {
  assert.equal(renderMarkdown(summarize(experiment, baseline, records)), renderMarkdown(summary));
});
