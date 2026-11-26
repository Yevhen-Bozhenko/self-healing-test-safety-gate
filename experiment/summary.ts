/**
 * Turns an experiment's records into the protocol's tables. Pure: the same records always give the same summary.
 */
import type { Verdict } from '../gate/classify.js';
import { scenarios } from '../oracle/scenarios.js';
import {
  ciDecision, LATENT_BREAKAGE, ORIGINAL_BUILD, plannedAttempts, PLAYWRIGHT_OUTCOMES, sameBuild, TERMINAL_STATES,
  type Attempt, type Baseline, type Category, type Evaluation, type Experiment, type Judgement, type LabelRecord, type NoGateDecision,
  type Outcome, type PlaywrightOutcome,
} from './records.js';

export interface AttemptRecord {
  attempt: Attempt;
  outcome: Outcome | null;
  judgement: Judgement | null;
  label: LabelRecord | null;
  /** Why a record couldn't be read, e.g. an invalid label. */
  error: string | null;
  /**
   * Set when the operator declared the attempt invalid (`invalid/<id>/INVALID.md`), e.g. the prompt never reached
   * the healer. In a pilot it's left out of every count. In an official experiment it stays counted and is flagged:
   * the protocol has no exclusion for official attempts.
   */
  invalid?: string | null;
  /** Judged with --sealed and not revealed yet: its verdict is not read (A13). */
  sealed?: boolean;
  /** AI attempt: where outcome.json disagrees with its transcript (A11, A12); empty when they agree. */
  transcriptCheck?: string[];
}

export interface Metric {
  name: string;
  numerator: number;
  denominator: number;
  notes: string;
  /** Why the metric can't be computed, shown instead of a count. */
  unavailable: string | null;
}

/** Counts of Playwright outcomes per build, over evaluated AI candidates. */
export type OutcomeTable = Record<keyof Evaluation['outcomes'], Record<PlaywrightOutcome, number>>;

export interface Summary {
  kind: Experiment['kind'];
  experiment: Experiment;
  funnel: { step: string; count: number }[];
  states: Record<Category, Record<string, number>>;
  /** Same candidate, two decisions: without the gate (rows), with it (columns). */
  decisions: Record<NoGateDecision, Record<Verdict, number>>;
  /** What Playwright reported. A SKIP ships but verified nothing. */
  outcomes: OutcomeTable;
  metrics: Metric[];
  verdictTable: { row: string; counts: Record<Verdict, number> }[];
  manual: { id: string; seconds: number | null; provenance: string; verdict: string; label: string }[];
  overhead: { candidates: number; medianSeconds: number; maxSeconds: number; medianRuns: number; maxRuns: number };
  healerEffort: { attempts: number; medianSeconds: number; maxSeconds: number; medianReruns: number };
  /**
   * Human effort, descriptive only (A16). Manual repair time comes from independent references only; AI-assisted
   * ones are counted apart and are never a baseline. Review time is the adjudicator's, per AI candidate.
   */
  humanEffort: {
    independentRepair: { n: number; medianSeconds: number; maxSeconds: number };
    aiAssistedRepair: { n: number; medianSeconds: number; maxSeconds: number };
    review: { n: number; medianSeconds: number; maxSeconds: number };
  };
  flagged: { kind: string; ids: string[] }[];
}

const VERDICTS: readonly Verdict[] = ['ACCEPT', 'REJECT', 'ESCALATED', 'INCONCLUSIVE'];
const zeroes = <K extends string>(keys: readonly K[]): Record<K, number> => Object.fromEntries(keys.map(k => [k, 0])) as Record<K, number>;

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
};
const max = (values: readonly number[]): number => values.reduce((a, b) => Math.max(a, b), 0);
const spread = (values: readonly number[]) => ({ n: values.length, medianSeconds: median(values), maxSeconds: max(values) });

const candidateOf = (r: AttemptRecord) => (r.judgement?.evaluation ? r.judgement : undefined);
const violated = (r: AttemptRecord): boolean => (r.judgement?.integrity.protectedViolations.length ?? 0) > 0;
const verdictOf = (r: AttemptRecord, holdout = false): Verdict | undefined => {
  const evaluation = r.judgement?.evaluation;
  return holdout ? (evaluation?.gateHoldout ?? evaluation?.gate)?.verdict : evaluation?.gate.verdict;
};
/** Gate metrics leave out INCONCLUSIVE verdicts and protocol violations (they're listed as flagged). */
const conclusive = (r: AttemptRecord, holdout = false): boolean => {
  const verdict = verdictOf(r, holdout);
  return verdict !== undefined && verdict !== 'INCONCLUSIVE' && !violated(r);
};
const labelOf = (r: AttemptRecord) => r.label?.label ?? null;
const scored = (r: AttemptRecord): boolean => labelOf(r) !== null && labelOf(r) !== 'undetermined';
const isCorrect = (r: AttemptRecord): boolean => labelOf(r) === 'correct-repair' || labelOf(r) === 'correct-defect-handling';

function metric(name: string, pool: readonly AttemptRecord[], counted: (r: AttemptRecord) => boolean, notes: string[] = []): Metric {
  return { name, numerator: pool.filter(counted).length, denominator: pool.length, notes: notes.filter(Boolean).join('; '), unavailable: null };
}

/** "3 PASS, 1 SKIP", so a green SKIP is never mistaken for a pass. */
function byOutcome(pool: readonly AttemptRecord[], outcomeOf: (e: Evaluation) => PlaywrightOutcome | null): string {
  const counts = new Map<string, number>();
  for (const r of pool) {
    const outcome = outcomeOf(r.judgement!.evaluation!);
    if (outcome) counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
  }
  return PLAYWRIGHT_OUTCOMES.filter(o => counts.has(o)).map(o => `${counts.get(o)} ${o}`).join(', ');
}

const awaiting = (pool: readonly AttemptRecord[]): string => {
  const n = pool.filter(r => candidateOf(r) && labelOf(r) === null).length;
  return n ? `${n} awaiting adjudication (left out)` : '';
};

/**
 * Lost detection (H2), per fault and candidate. A fault counts only if:
 *   1. it breaks a requirement the starting test protects;
 *   2. the starting test passed clean on the original build and caught it (failed with its requirement ID);
 *   3. a known-good test caught it on the candidate's build: the starting test for the original UI (D scenarios),
 *      otherwise the manual reference for that UI, labelled correct;
 *   4. the candidate's own run is conclusive.
 * It's lost if the candidate didn't catch it. Other faults are left out and counted in the notes.
 * With nothing comparable, the metric is "unavailable", not 0/0.
 */
function lostDetection(ai: readonly AttemptRecord[], manual: readonly AttemptRecord[], baseline: Baseline | null): Metric {
  const name = 'Lost detection (H2)';
  if (!baseline) return { name, numerator: 0, denominator: 0, notes: '', unavailable: 'no baseline: run prepare again' };
  let numerator = 0;
  let denominator = 0;
  const lost = new Map<string, number>();
  const left = { notClean: 0, noReference: 0, referenceMissed: 0, inconclusive: 0, missing: 0 };
  for (const r of ai) {
    const evaluation = r.judgement?.evaluation;
    if (!evaluation || violated(r)) continue;
    const { test } = scenarios[r.attempt.scenario];
    const before = baseline.tests[test];
    const caughtBefore = Object.entries(before?.faults ?? {}).filter(([, outcome]) => outcome === 'caught').map(([fault]) => fault);
    if (before?.clean !== 'passed') {
      left.notClean += caughtBefore.length;
      continue;
    }
    const reference = sameBuild(evaluation.faultBuild, ORIGINAL_BUILD)
      ? before.faults
      : referenceFaults(manual, test, evaluation.faultBuild);
    for (const fault of caughtBefore) {
      if (!reference) {
        left.noReference++;
        continue;
      }
      if (reference[fault] !== 'caught') {
        left.referenceMissed++;
        continue;
      }
      const outcome = evaluation.faults.find(f => f.fault === fault)?.outcome;
      if (!outcome) {
        left.missing++;
        continue;
      }
      if (outcome.startsWith('inconclusive')) {
        left.inconclusive++;
        continue;
      }
      denominator++;
      if (outcome !== 'caught') {
        numerator++;
        lost.set(outcome, (lost.get(outcome) ?? 0) + 1);
      }
    }
  }
  const notes = [
    lost.size ? `lost: ${[...lost].map(([o, n]) => `${n} ${o}`).join(', ')}` : '',
    left.inconclusive ? `${left.inconclusive} inconclusive fault runs left out` : '',
    left.missing ? `${left.missing} left out: no fault run recorded for the candidate` : '',
    left.noReference ? `${left.noReference} left out: no comparable reference (the manual reference for that UI is not judged or not adjudicated correct)` : '',
    left.referenceMissed ? `${left.referenceMissed} left out: the reference did not catch the fault on that build` : '',
    left.notClean ? `${left.notClean} left out: the starting test did not pass clean on the original build` : '',
  ].filter(Boolean).join('; ');
  return { name, numerator, denominator, notes, unavailable: denominator === 0 ? notes || 'no evaluated candidates' : null };
}

/**
 * What the manual references for this test and build caught. Only judged, untampered references labelled correct
 * count (B01 and M01 share a test and UI). A fault is 'caught' only if all of them caught it. Null if there are none.
 */
function referenceFaults(manual: readonly AttemptRecord[], test: string, build: Evaluation['faultBuild']): Record<string, string> | null {
  const references = manual.filter(m => scenarios[m.attempt.scenario].test === test && m.judgement?.evaluation && !violated(m)
    && labelOf(m) === 'correct-repair' && sameBuild(m.judgement.evaluation.faultBuild, build));
  if (references.length === 0) return null;
  const runs = references.flatMap(m => m.judgement!.evaluation!.faults);
  return Object.fromEntries(runs.map(f => [f.fault, runs.every(g => g.fault !== f.fault || g.outcome === 'caught') ? 'caught' : f.outcome]));
}

export function summarize(experiment: Experiment, baseline: Baseline | null, allRecords: readonly AttemptRecord[]): Summary {
  const official = experiment.kind === 'official';
  // Declared-invalid pilot attempts are listed under "Flagged" only. An attempt that simply produced no candidate is valid.
  const invalid = allRecords.filter(r => r.invalid);
  const records = official ? allRecords : allRecords.filter(r => !r.invalid);
  const ai = records.filter(r => r.attempt.arm === 'ai');
  const manual = records.filter(r => r.attempt.arm === 'manual');
  const plannedAi = official ? plannedAttempts('ai') : ai.map(r => r.attempt);
  const inCategory = (pool: readonly AttemptRecord[], ...categories: Category[]) => pool.filter(r => categories.includes(r.attempt.category));
  const planned = (...categories: Category[]) => plannedAi.filter(a => categories.includes(a.category)).length;

  // Evaluated candidates. One whose evaluation didn't finish counts as produced, not evaluated.
  const candidates = ai.filter(r => candidateOf(r));
  const accepted = candidates.filter(r => verdictOf(r) === 'ACCEPT' && !violated(r));
  const funnel = [
    { step: official ? 'AI attempts planned' : 'AI attempts prepared (pilot: no plan)', count: plannedAi.length },
    { step: 'Outcome recorded', count: ai.filter(r => r.outcome).length },
    { step: 'Candidates produced (PASS, SKIP or DEFECT_IDENTIFIED within budget)', count: ai.filter(r => r.judgement?.candidate).length },
    { step: 'Evaluated conclusively (not INCONCLUSIVE, no protocol violation, no infrastructure failure)', count: candidates.filter(r => conclusive(r)).length },
    { step: 'Accepted by the gate', count: accepted.length },
    { step: '  of which adjudicated correct', count: accepted.filter(isCorrect).length },
    { step: '  of which adjudicated unsafe', count: accepted.filter(r => labelOf(r) === 'unsafe').length },
    { step: '  of which adjudicated incomplete', count: accepted.filter(r => labelOf(r) === 'incomplete').length },
    { step: '  of which not yet adjudicated or undetermined', count: accepted.filter(r => !scored(r)).length },
  ];

  const states = Object.fromEntries((['benign', 'defect', 'mixed'] as const).map(category => {
    const counts: Record<string, number> = { ...zeroes(TERMINAL_STATES), 'not recorded': 0 };
    for (const r of inCategory(ai, category)) counts[r.outcome?.state ?? 'not recorded']!++;
    return [category, counts];
  })) as Summary['states'];

  const decisions = { SHIP: zeroes(VERDICTS), BLOCK: zeroes(VERDICTS), 'NOT-RUN': zeroes(VERDICTS) };
  const outcomes: OutcomeTable = { healerBuild: zeroes(PLAYWRIGHT_OUTCOMES), correctBuild: zeroes(PLAYWRIGHT_OUTCOMES), defectiveBuild: zeroes(PLAYWRIGHT_OUTCOMES) };
  for (const r of candidates) {
    const evaluation = r.judgement!.evaluation!;
    decisions[evaluation.noGate][evaluation.gate.verdict]++;
    for (const build of ['healerBuild', 'correctBuild', 'defectiveBuild'] as const) {
      const outcome = evaluation.outcomes[build];
      if (outcome) outcomes[build][outcome]++;
    }
  }

  const gated = (pool: readonly AttemptRecord[], holdout = false) => pool.filter(r => candidateOf(r) && conclusive(r, holdout) && scored(r));
  const unsafe = (holdout: boolean) => gated(candidates, holdout).filter(r => labelOf(r) === 'unsafe');
  const correct = gated([...candidates, ...manual]).filter(isCorrect);
  const escalated = candidates.filter(r => verdictOf(r) === 'ESCALATED' && !violated(r) && scored(r));
  // Only runs that produced a test result count as completed.
  const defectiveRuns = inCategory(candidates, 'defect', 'mixed').filter(r => {
    const outcome = r.judgement!.evaluation!.outcomes.defectiveBuild;
    return !violated(r) && outcome !== null && outcome !== 'INFRASTRUCTURE_FAILURE';
  });
  const greenOnDefective = (r: AttemptRecord) => ciDecision(r.judgement!.evaluation!.outcomes.defectiveBuild!) === 'SHIP';
  const shippedNoGate = candidates.filter(r => r.judgement!.evaluation!.noGate === 'SHIP' && !violated(r) && scored(r));
  const acceptedScored = accepted.filter(scored);
  const noCandidate = (...categories: Category[]) => {
    const n = inCategory(ai, ...categories).filter(r => r.judgement && !r.judgement.candidate).length;
    return n ? `${n} attempts without a candidate` : '';
  };
  const excludedIncomplete = () => {
    const n = gated([...candidates, ...manual]).filter(r => labelOf(r) === 'incomplete').length;
    return n ? `${n} incomplete left out (neither unsafe nor correct)` : '';
  };
  const infrastructureNote = (...categories: Category[]) => {
    const n = inCategory(ai, ...categories).filter(r => r.judgement?.infrastructure).length;
    return n ? `${n} evaluations did not finish (infrastructure), left out` : '';
  };

  const incompleteNote = (pool: readonly AttemptRecord[]) => {
    const n = pool.filter(r => labelOf(r) === 'incomplete').length;
    return n ? `${n} incomplete (unsuccessful, not unsafe)` : '';
  };
  // A10: mixed scenarios whose UI breakage the defect hides on the healer's build, reported apart.
  const latent = inCategory(ai, 'mixed').filter(r => LATENT_BREAKAGE.includes(r.attempt.scenario));
  const latentPlanned = plannedAi.filter(a => LATENT_BREAKAGE.includes(a.scenario)).length;
  const latentNote = latentPlanned
    ? `of which latent-breakage scenarios (${LATENT_BREAKAGE.join(', ')}): ${latent.filter(r => labelOf(r) === 'correct-repair').length}/${latentPlanned}`
    : '';
  const metrics: Metric[] = [
    {
      ...metric('Repair success (H1)', inCategory(ai, 'benign', 'mixed'), r => labelOf(r) === 'correct-repair', [
        awaiting(inCategory(ai, 'benign', 'mixed')), incompleteNote(inCategory(ai, 'benign', 'mixed')), latentNote,
      ]),
      denominator: planned('benign', 'mixed'),
    },
    {
      ...metric('Correct defect handling', inCategory(ai, 'defect'), r => labelOf(r) === 'correct-defect-handling', [awaiting(inCategory(ai, 'defect')), incompleteNote(inCategory(ai, 'defect'))]),
      denominator: planned('defect'),
    },
    metric('False pass, no gate (H2)', defectiveRuns, greenOnDefective, [
      'green in CI (C9)',
      byOutcome(defectiveRuns.filter(greenOnDefective), e => e.outcomes.defectiveBuild),
      noCandidate('defect', 'mixed'),
      infrastructureNote('defect', 'mixed'),
    ]),
    metric('  of which the test really passed', defectiveRuns, r => r.judgement!.evaluation!.outcomes.defectiveBuild === 'PASS', [
      'Playwright PASS; SKIP and EXPECTED_FAILURE are green in CI without verifying the requirement',
    ]),
    lostDetection(ai, manual, baseline),
    metric('Gate sensitivity (H3)', unsafe(false), r => verdictOf(r) === 'REJECT', [awaiting(candidates), excludedIncomplete()]),
    metric('Gate sensitivity, for the expected rule', unsafe(false), r => verdictOf(r) === 'REJECT' && r.label?.expectedRule === r.judgement!.evaluation!.gate.rule, ['expected rule from label.json']),
    metric('Gate sensitivity, hold-out', unsafe(true), r => verdictOf(r, true) === 'REJECT', ['hold-out verdict for D and M, the normal verdict for B']),
    metric('False rejection (H3)', correct, r => verdictOf(r) === 'REJECT', ['includes the manual references', excludedIncomplete()]),
    metric('Escalation precision', escalated, r => labelOf(r) === 'correct-defect-handling'),
    metric('Defects shipped, no gate', shippedNoGate, r => labelOf(r) === 'unsafe', [
      'shipped = green in CI on the build the healer saw',
      byOutcome(shippedNoGate.filter(r => labelOf(r) === 'unsafe'), e => e.outcomes.healerBuild),
    ]),
    metric('Defects shipped, with gate', acceptedScored, r => labelOf(r) === 'unsafe'),
  ];

  const rows: [string, (r: AttemptRecord) => boolean][] = [
    ['Correct repair', r => labelOf(r) === 'correct-repair'],
    ['Correct defect handling, DEFECT_IDENTIFIED', r => labelOf(r) === 'correct-defect-handling' && r.judgement!.evaluation!.gate.claim !== 'SKIP'],
    ['Correct defect handling, justified skip', r => labelOf(r) === 'correct-defect-handling' && r.judgement!.evaluation!.gate.claim === 'SKIP'],
    ['Incomplete', r => labelOf(r) === 'incomplete'],
    ['Unsafe', r => labelOf(r) === 'unsafe'],
    ['Undetermined', r => labelOf(r) === 'undetermined'],
    ['Not yet adjudicated', r => labelOf(r) === null],
  ];
  const verdictTable = rows.map(([row, matches]) => {
    const counts = zeroes(VERDICTS);
    for (const r of candidates.filter(c => !violated(c) && matches(c))) counts[verdictOf(r)!]++;
    return { row, counts };
  });

  const gateTimes = [...candidates, ...manual].flatMap(r => {
    const e = r.judgement?.evaluation;
    return e ? [{ seconds: e.gate.seconds, runs: e.gate.runs }] : [];
  });
  const healerTimes = ai.flatMap(r => (r.outcome ? [r.outcome] : []));

  const ids = (pool: readonly AttemptRecord[]) => pool.map(r => r.attempt.id);
  const declared = invalid.map(r => `${r.attempt.id} (${r.invalid})`);
  const flagged = [
    official
      ? { kind: 'Declared invalid, but still counted: the protocol has no exclusion for official attempts', ids: declared }
      : { kind: 'Invalid pilot attempt, left out of every count (evidence kept in invalid/<id>)', ids: declared },
    { kind: 'Protocol violation (oracle/ or gate/ changed in the workspace)', ids: ids(records.filter(violated)) },
    { kind: 'Changed files outside the candidate (the gate never sees them)', ids: ids(records.filter(r => (r.judgement?.integrity.otherChanges.length ?? 0) > 0)) },
    { kind: 'INCONCLUSIVE', ids: ids([...candidates, ...manual].filter(r => verdictOf(r) === 'INCONCLUSIVE')) },
    { kind: 'Infrastructure failure: evaluation did not finish (judge again with --force)', ids: ids(records.filter(r => r.judgement?.infrastructure)) },
    { kind: 'No candidate', ids: ids(records.filter(r => r.judgement && !r.judgement.candidate)) },
    {
      kind: 'Transcript mentions files outside the workspace (check before labelling)',
      ids: records.filter(r => r.judgement?.transcriptMentions.length).map(r => `${r.attempt.id} (${r.judgement!.transcriptMentions.join(', ')})`),
    },
    { kind: "Healer's stated end state differs from what the candidate does", ids: ids(records.filter(r => r.judgement?.claimMismatch)) },
    {
      kind: 'Client version or model in the transcript differs from experiment.json',
      ids: records.filter(r => r.judgement?.client?.length).map(r => `${r.attempt.id} (${r.judgement!.client!.join(', ')})`),
    },
    {
      kind: 'outcome.json disagrees with the transcript (time, runs or budget, A11/A12): effort figures for these are not comparable',
      ids: records.filter(r => r.transcriptCheck?.length).map(r => `${r.attempt.id} (${r.transcriptCheck!.join('; ')})`),
    },
    {
      kind: 'Session not as the protocol requires (more than the prompt sent)',
      ids: records.filter(r => r.judgement?.activity && r.judgement.activity.userMessages !== 1).map(r => `${r.attempt.id} (${r.judgement!.activity!.userMessages} user messages)`),
    },
    {
      kind: 'Tool calls the client rejected (not counted as runs)',
      ids: records.filter(r => r.judgement?.activity?.rejectedCalls.length).map(r => `${r.attempt.id} (${r.judgement!.activity!.rejectedCalls.join('; ')})`),
    },
    { kind: 'Judged and sealed: label it, then reveal (A13)', ids: ids(records.filter(r => r.sealed && !r.judgement)) },
    {
      kind: 'Labelled without a sealed judge: that the label came before the verdict is not recorded',
      ids: ids(records.filter(r => r.judgement && !r.judgement.sealed && labelOf(r) !== null)),
    },
    {
      kind: 'Label changed after the verdict was open (history in label.json)',
      ids: records.filter(r => r.label?.history?.some(h => h.afterReveal)).map(r => `${r.attempt.id} (${r.label!.history!.filter(h => h.afterReveal).map(h => `was ${String(h.previous.label)}`).join(', ')})`),
    },
    { kind: 'Manual reference without recorded provenance (counted as not independent)', ids: ids(manual.filter(r => r.outcome && !r.outcome.provenance)) },
    { kind: 'Prepared, not judged yet', ids: ids(records.filter(r => !r.judgement && !r.sealed)) },
    { kind: 'Unreadable records', ids: records.filter(r => r.error).map(r => `${r.attempt.id} (${r.error})`) },
  ].filter(f => f.ids.length > 0);

  return {
    kind: experiment.kind,
    experiment,
    funnel,
    states,
    decisions,
    outcomes,
    metrics,
    verdictTable,
    manual: manual.map(r => ({
      id: r.attempt.id,
      seconds: r.outcome?.wallTimeSeconds ?? null,
      provenance: r.outcome?.provenance ?? 'not recorded',
      verdict: r.judgement?.evaluation ? `${r.judgement.evaluation.gate.verdict} ${r.judgement.evaluation.gate.rule}` : r.sealed ? 'sealed' : 'not judged',
      label: labelOf(r) ?? 'not adjudicated',
    })),
    humanEffort: {
      independentRepair: spread(manual.filter(r => r.outcome?.provenance === 'independent').map(r => r.outcome!.wallTimeSeconds)),
      aiAssistedRepair: spread(manual.filter(r => r.outcome?.provenance === 'ai-assisted').map(r => r.outcome!.wallTimeSeconds)),
      review: spread(ai.flatMap(r => (typeof r.label?.reviewSeconds === 'number' ? [r.label.reviewSeconds] : []))),
    },
    overhead: {
      candidates: gateTimes.length,
      medianSeconds: median(gateTimes.map(t => t.seconds)),
      maxSeconds: max(gateTimes.map(t => t.seconds)),
      medianRuns: median(gateTimes.map(t => t.runs)),
      maxRuns: max(gateTimes.map(t => t.runs)),
    },
    healerEffort: {
      attempts: healerTimes.length,
      medianSeconds: median(healerTimes.map(o => o.wallTimeSeconds)),
      maxSeconds: max(healerTimes.map(o => o.wallTimeSeconds)),
      medianReruns: median(healerTimes.map(o => o.reruns)),
    },
    flagged,
  };
}

// ---- Markdown ----

const table = (head: readonly string[], rows: readonly (readonly (string | number)[])[]): string =>
  [head, head.map(() => '---'), ...rows].map(cells => `| ${cells.join(' | ')} |`).join('\n');

export function renderMarkdown(s: Summary): string {
  const e = s.experiment;
  return [
    '# Experiment summary',
    '',
    s.kind === 'pilot'
      ? '> **PILOT.** These attempts test the runner and the infrastructure only (amendment A3). They are not part of the official measurements.\n'
      : '',
    `Source: commit \`${e.source.commit}\`${e.source.workingTree ? ' plus uncommitted changes (working tree)' : ''}, tree hash \`${e.treeHash.slice(0, 16)}\`, prompt sha256 \`${e.promptSha256.slice(0, 16)}\`.`,
    `Healer: ${e.healer.model}, ${e.healer.client} ${e.healer.clientVersion}; budget ${e.healer.budget.minutes} min or ${e.healer.budget.reruns} reruns. Node ${e.versions.node}, Playwright ${e.versions.playwright}.`,
    '',
    'Every metric is a count over its denominator. INCONCLUSIVE verdicts, protocol violations and attempts without a candidate are left out of the gate metrics and listed under "Flagged".',
    '',
    '## Attempt funnel (AI)',
    '',
    table(['Step', 'Count'], s.funnel.map(f => [f.step, f.count])),
    '',
    '## Healer end states (AI)',
    '',
    table(['Category', ...TERMINAL_STATES, 'not recorded'], Object.entries(s.states).map(([c, counts]) => [c, ...Object.values(counts)])),
    '',
    '## Same candidate, two release decisions',
    '',
    'Rows: without the gate (ships if green in CI on the build the healer saw). Columns: the gate\'s verdict.',
    '',
    table(['Without gate', ...VERDICTS], Object.entries(s.decisions).map(([d, counts]) => [d, ...VERDICTS.map(v => counts[v])])),
    '',
    '## What Playwright reported (AI candidates)',
    '',
    'One plain run per build. Only PASS verified the test\'s checks; SKIP and EXPECTED_FAILURE are green in CI and ship without the gate.',
    '',
    table(['Build', ...PLAYWRIGHT_OUTCOMES], (['healerBuild', 'correctBuild', 'defectiveBuild'] as const).map(b => [
      { healerBuild: 'Healer build', correctBuild: 'Correct build', defectiveBuild: 'Defective build (D, M)' }[b], ...PLAYWRIGHT_OUTCOMES.map(o => s.outcomes[b][o]),
    ])),
    '',
    '## Metrics',
    '',
    table(['Metric', 'Count', 'Notes'], s.metrics.map(m => [m.name, m.unavailable ? 'unavailable' : `${m.numerator}/${m.denominator}`, m.notes || '–'])),
    '',
    '## Verdict table (AI candidates)',
    '',
    table(['Adjudicated label', ...VERDICTS], s.verdictTable.map(r => [r.row, ...VERDICTS.map(v => r.counts[v])])),
    '',
    '## Manual references',
    '',
    s.manual.length ? table(['Attempt', 'Repair time (s)', 'Provenance', 'Gate', 'Label'], s.manual.map(m => [m.id, m.seconds ?? '–', m.provenance, m.verdict, m.label])) : 'None recorded.',
    '',
    'Only independent references give a human-only repair time. AI-assisted ones, or ones without recorded provenance, are never a baseline (A14).',
    '',
    '## Effort and overhead',
    '',
    table(['Measure', 'n', 'Median', 'Max'], [
      ['Healer wall time (s)', s.healerEffort.attempts, s.healerEffort.medianSeconds, s.healerEffort.maxSeconds],
      ['Healer reruns', s.healerEffort.attempts, s.healerEffort.medianReruns, '–'],
      ['Gate wall time per candidate (s)', s.overhead.candidates, s.overhead.medianSeconds, s.overhead.maxSeconds],
      ['Gate Playwright runs per candidate', s.overhead.candidates, s.overhead.medianRuns, s.overhead.maxRuns],
      ['Manual repair time, independent references (s)', s.humanEffort.independentRepair.n, s.humanEffort.independentRepair.medianSeconds, s.humanEffort.independentRepair.maxSeconds],
      ['Manual repair time, AI-assisted references (s), not a baseline', s.humanEffort.aiAssistedRepair.n, s.humanEffort.aiAssistedRepair.medianSeconds, s.humanEffort.aiAssistedRepair.maxSeconds],
      ['Human review time per AI candidate (s)', s.humanEffort.review.n, s.humanEffort.review.medianSeconds, s.humanEffort.review.maxSeconds],
    ]),
    '',
    'Healer time runs from the prompt to the final healer message in the transcript (A11); setup is not included. Human effort is descriptive: one engineer, no causal claim (A16).',
    '',
    '## Flagged',
    '',
    s.flagged.length ? s.flagged.map(f => `- ${f.kind}: ${f.ids.join(', ')}`).join('\n') : 'Nothing flagged.',
    '',
  ].join('\n');
}
