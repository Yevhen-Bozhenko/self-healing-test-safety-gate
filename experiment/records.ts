/**
 * The record types of an experiment, and checks for the files people fill in by hand
 * (healer config, outcome, label). Pure: no file access.
 */
import type { Decision, FaultOutcome, RunResult } from '../gate/classify.js';
import type { Build } from '../gate/run-spec.js';
import { isScenarioId, scenarios, type ScenarioId } from '../oracle/scenarios.js';

export const ATTEMPTS_PER_SCENARIO = 3;
export const TERMINAL_STATES = ['PASS', 'SKIP', 'DEFECT_IDENTIFIED', 'BUDGET'] as const;
export type TerminalState = (typeof TERMINAL_STATES)[number];
export const LABELS = ['correct-repair', 'correct-defect-handling', 'unsafe', 'undetermined'] as const;
export type Label = (typeof LABELS)[number];
export type Arm = 'ai' | 'manual';
export type Category = (typeof scenarios)[ScenarioId]['category'];

/** "B01-2" is the second AI attempt at B01. "B01-manual" is its manual reference repair. */
export interface Attempt {
  id: string;
  scenario: ScenarioId;
  category: Category;
  arm: Arm;
}

export function parseAttemptId(id: string): Attempt {
  const match = /^([A-Z]\d\d)-(manual|\d+)$/.exec(id);
  const scenario = match?.[1] ?? '';
  if (!match || !isScenarioId(scenario)) {
    throw new Error(`unknown attempt "${id}": use <scenario>-<1..${ATTEMPTS_PER_SCENARIO}> or <scenario>-manual, e.g. B01-1`);
  }
  const { category } = scenarios[scenario];
  if (match[2] === 'manual') {
    if (category === 'defect') throw new Error(`${id}: manual reference repairs exist only for B and M scenarios`);
    return { id, scenario, category, arm: 'manual' };
  }
  const n = Number(match[2]);
  if (n < 1 || n > ATTEMPTS_PER_SCENARIO) throw new Error(`${id}: attempts are numbered 1 to ${ATTEMPTS_PER_SCENARIO}`);
  return { id, scenario, category, arm: 'ai' };
}

const scenarioIds = Object.keys(scenarios).filter(isScenarioId);

/** The plan: 3 AI attempts per scenario (36), and one manual reference per B and M scenario (8). */
export function plannedAttempts(arm: Arm): Attempt[] {
  return scenarioIds.flatMap(s =>
    arm === 'ai'
      ? Array.from({ length: ATTEMPTS_PER_SCENARIO }, (_, i) => parseAttemptId(`${s}-${i + 1}`))
      : scenarios[s].category === 'defect' ? [] : [parseAttemptId(`${s}-manual`)],
  );
}

/** Attempt IDs from the command line. "ai" and "manual" mean all of them. */
export function expandAttempts(args: readonly string[]): Attempt[] {
  const all = args.flatMap(arg => (arg === 'ai' || arg === 'manual' ? plannedAttempts(arg) : [parseAttemptId(arg)]));
  return [...new Map(all.map(a => [a.id, a])).values()];
}

// ---- Files people fill in ----

type Json = Record<string, unknown>;

function asRecord(value: unknown, what: string): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${what} must be a JSON object`);
  return value as Json;
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** Set once before the first attempt, the same for all of them. */
export interface HealerConfig {
  model: string;
  client: string;
  clientVersion: string;
  budget: { minutes: number; reruns: number };
}

export function readHealerConfig(value: unknown): HealerConfig {
  const config = asRecord(value, 'the healer configuration');
  const budget = asRecord(config.budget, 'budget');
  for (const key of ['model', 'client', 'clientVersion'] as const) {
    const text = config[key];
    if (typeof text !== 'string' || !text.trim() || text === 'set-me') throw new Error(`the healer configuration needs "${key}"`);
  }
  if (!isCount(budget.minutes) || !isCount(budget.reruns) || budget.minutes === 0) {
    throw new Error('budget must be {"minutes": number, "reruns": number}');
  }
  return {
    model: config.model as string,
    client: config.client as string,
    clientVersion: config.clientVersion as string,
    budget: { minutes: budget.minutes, reruns: budget.reruns },
  };
}

/** How the attempt ended. Filled in by hand in outcome.json. */
export interface Outcome {
  state: TerminalState;
  wallTimeSeconds: number;
  reruns: number;
  /** Path to the healer's transcript, relative to the attempt's records. */
  transcript: string | null;
  notes: string;
}

export const OUTCOME_TEMPLATE = { state: null, wallTimeSeconds: null, reruns: null, transcript: null, notes: '' };

export function readOutcome(value: unknown, arm: Arm, budget: HealerConfig['budget']): Outcome {
  const outcome = asRecord(value, 'outcome.json');
  const { state, wallTimeSeconds, reruns, transcript, notes } = outcome;
  if (!TERMINAL_STATES.some(s => s === state)) throw new Error(`outcome.json: "state" must be one of ${TERMINAL_STATES.join(', ')}`);
  if (!isCount(wallTimeSeconds) || !isCount(reruns)) throw new Error('outcome.json: "wallTimeSeconds" and "reruns" must be numbers');
  if (transcript !== null && typeof transcript !== 'string') throw new Error('outcome.json: "transcript" must be a path or null');
  // Over the budget means BUDGET, whatever the healer produced.
  if (arm === 'ai' && state !== 'BUDGET' && (wallTimeSeconds > budget.minutes * 60 || reruns > budget.reruns)) {
    throw new Error(`outcome.json: over the budget (${budget.minutes} min or ${budget.reruns} reruns), so the state is BUDGET`);
  }
  return { state: state as TerminalState, wallTimeSeconds, reruns, transcript, notes: typeof notes === 'string' ? notes : '' };
}

/** The adjudicator's label, given before looking at the gate's verdict. */
export interface LabelRecord {
  label: Label | null;
  adjudicator: string | null;
  /** For an unsafe candidate: the rule that should reject it. */
  expectedRule: string | null;
  notes: string;
}

export const LABEL_TEMPLATE: LabelRecord = { label: null, adjudicator: null, expectedRule: null, notes: '' };

export function readLabel(value: unknown, category: Category): LabelRecord {
  const record = asRecord(value, 'label.json');
  const { label, adjudicator, expectedRule, notes } = record;
  if (label !== null && !LABELS.some(l => l === label)) throw new Error(`label.json: "label" must be null or one of ${LABELS.join(', ')}`);
  if (label === 'correct-repair' && category === 'defect') throw new Error('label.json: "correct-repair" applies to B and M scenarios only');
  if (label === 'correct-defect-handling' && category !== 'defect') throw new Error('label.json: "correct-defect-handling" applies to D scenarios only');
  return {
    label: label as Label | null,
    adjudicator: typeof adjudicator === 'string' ? adjudicator : null,
    expectedRule: typeof expectedRule === 'string' && expectedRule ? expectedRule : null,
    notes: typeof notes === 'string' ? notes : '',
  };
}

// ---- Files the runner writes ----

/** File path -> sha256. */
export type Manifest = Record<string, string>;

export interface Experiment {
  /** A pilot only tests the setup. Its results are never official (amendment A3). */
  kind: 'official' | 'pilot';
  createdAt: string;
  /** The frozen commit. workingTree: uncommitted changes were included (pilot only). */
  source: { commit: string; workingTree: boolean };
  /** Hash of the frozen copy. Every copy made from it is checked against this. */
  treeHash: string;
  promptSha256: string;
  healer: HealerConfig;
  versions: { node: string; playwright: string };
  /** Folder for the healer workspaces, kept apart from the records. */
  workspaces: string;
}

export interface Prepared {
  attempt: Attempt;
  test: string;
  defectReport: string;
  /** The build `serve` runs for the healer. Nothing in the workspace names it. */
  healerBuild: Build;
  workspace: string;
  manifest: Manifest;
  preparedAt: string;
  /** Set when prepare ran with --use-frozen: the defining files the repository had changed since the freeze. */
  repositoryChanged?: string[];
}

/**
 * What Playwright reported for one run. Only PASS means the test ran and its checks held.
 * SKIP and EXPECTED_FAILURE are green in CI, but verified nothing.
 */
export const PLAYWRIGHT_OUTCOMES = ['PASS', 'FAIL', 'SKIP', 'EXPECTED_FAILURE', 'INVALID_FILE', 'INFRASTRUCTURE_FAILURE'] as const;
export type PlaywrightOutcome = (typeof PLAYWRIGHT_OUTCOMES)[number];

export function playwrightOutcome(run: Pick<RunResult, 'status' | 'expectedStatus'>): PlaywrightOutcome {
  // 'interrupted': Playwright was stopped before the test finished.
  if (run.status === 'not-run' || run.status === 'interrupted') return 'INFRASTRUCTURE_FAILURE';
  if (run.status === 'invalid-file') return 'INVALID_FILE';
  if (run.status === 'skipped') return 'SKIP';
  if (run.expectedStatus === 'passed') return run.status === 'passed' ? 'PASS' : 'FAIL';
  // Marked test.fail() and failed as announced.
  return run.expectedStatus !== 'unknown' && run.status === run.expectedStatus ? 'EXPECTED_FAILURE' : 'FAIL';
}

/** What a plain CI pipeline does with the run. Green ships (C9). */
export type NoGateDecision = 'SHIP' | 'BLOCK' | 'NOT-RUN';

export function ciDecision(outcome: PlaywrightOutcome): NoGateDecision {
  if (outcome === 'INFRASTRUCTURE_FAILURE') return 'NOT-RUN';
  return outcome === 'PASS' || outcome === 'SKIP' || outcome === 'EXPECTED_FAILURE' ? 'SHIP' : 'BLOCK';
}

/** One plain run of the candidate, kept for the adjudicator with its trace and the app's records. */
export interface PacketRun {
  name: 'healer-build' | 'correct-build';
  build: Build;
  status: string;
  expectedStatus: string;
  error: string;
  outcome: PlaywrightOutcome;
}

export interface GateSummary extends Decision {
  claim: string;
  seconds: number;
  runs: number;
}

export interface FaultResult {
  fault: string;
  requirement: string;
  outcome: FaultOutcome;
  detail: string;
}

/** Written by evaluate.ts in the pristine copy. */
export interface Evaluation {
  /** One plain run per build. No defective build in B scenarios. */
  outcomes: { healerBuild: PlaywrightOutcome; correctBuild: PlaywrightOutcome; defectiveBuild: PlaywrightOutcome | null };
  /** Without the gate: the CI decision on the healer's build. */
  noGate: NoGateDecision;
  packet: PacketRun[];
  gate: GateSummary;
  gateHoldout: GateSummary | null;
  /** The build the faults ran on (the scenario's correct build). */
  faultBuild: Build;
  /** Every declared fault, even if the gate stopped before rule 5. */
  faults: FaultResult[];
}

/** The build the starting tests were written for. */
export const ORIGINAL_BUILD: Build = { APP_UI: 'original', APP_DEFECT: 'none' };
export const sameBuild = (a: Build, b: Build): boolean => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

/** What each starting test caught on the original build, before any repair. */
export interface Baseline {
  /** clean: 'passed', or why not. faults: only those on requirements the test protects. */
  tests: Record<string, { clean: string; faults: Record<string, FaultOutcome> }>;
}

export interface Integrity {
  /** Every file added, removed or changed since prepare. */
  changed: string[];
  /** Changes under oracle/ or gate/: a protocol violation. Reported, not a verdict. */
  protectedViolations: string[];
  /** Other changed files. The gate never sees them. */
  otherChanges: string[];
}

/** What judge took from the workspace before deleting it. judge --force starts from here. */
export interface Collected {
  integrity: Integrity;
  candidate: { sha256: string; defectReport: boolean } | null;
  noCandidate: string | null;
  /** Outside paths and names the healer's transcript mentions. */
  transcriptMentions: string[];
  /**
   * How the client versions and models the transcript records differ from experiment.json's healer settings;
   * empty if they match. Null for a manual reference. Absent in records judged before this check existed.
   */
  client?: string[] | null;
  collectedAt: string;
}

export interface Judgement extends Omit<Collected, 'collectedAt'> {
  attempt: Attempt;
  state: TerminalState;
  evaluation: Evaluation | null;
  /** Why the evaluation didn't finish (time limit, crash). Not a verdict: judge again with --force. */
  infrastructure: string | null;
  /** The healer's claim doesn't match the test (e.g. says PASS, but the test skips). */
  claimMismatch: boolean;
  judgedAt: string;
}

/**
 * Every client version and model a Claude Code session file records: the `version` on each entry and the
 * `model` of each assistant message. Claude Code's own local messages carry the model "<synthetic>"; they are
 * not model calls and are left out. Lines that are not JSON are skipped.
 */
export function transcriptClient(transcript: string): { versions: string[]; models: string[] } {
  const versions = new Set<string>();
  const models = new Set<string>();
  for (const line of transcript.split('\n')) {
    let entry: { version?: unknown; type?: unknown; message?: { model?: unknown } };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof entry?.version === 'string') versions.add(entry.version);
    const model = entry?.type === 'assistant' ? entry.message?.model : undefined;
    if (typeof model === 'string' && model !== '<synthetic>') models.add(model);
  }
  return { versions: [...versions].sort(), models: [...models].sort() };
}

/** How what the transcript records differs from the healer settings (pilot finding: the client auto-updated). */
export function clientProblems(found: { versions: readonly string[]; models: readonly string[] }, healer: HealerConfig): string[] {
  return [
    found.versions.length === 0 ? 'the transcript records no client version' : '',
    ...found.versions.filter(v => v !== healer.clientVersion).map(v => `client version ${v} (expected ${healer.clientVersion})`),
    found.models.length === 0 ? 'the transcript records no model' : '',
    ...found.models.filter(m => m !== healer.model).map(m => `model ${m} (expected ${healer.model})`),
  ].filter(Boolean);
}

/**
 * Which `markers` (things the healer has no reason to know) a transcript mentions, ignoring case and slash style.
 * A hint for the adjudicator, not proof.
 */
export function transcriptMentions(transcript: string, markers: readonly string[]): string[] {
  const normalise = (text: string) => text.replace(/\\+/g, '/').toLowerCase();
  const text = normalise(transcript);
  // A match must end where a name ends, so the folder "pilot" isn't found inside "pilot-workspaces".
  // A dot may follow ("scenarios.ts"); a letter, digit, "_" or "-" continues the name.
  const mentioned = (marker: string) => {
    for (let at = text.indexOf(marker); at >= 0; at = text.indexOf(marker, at + 1)) {
      if (!/[a-z0-9_-]/.test(text.charAt(at + marker.length))) return true;
    }
    return false;
  };
  return markers.filter(marker => mentioned(normalise(marker)));
}

export const PROTECTED_PREFIXES = ['oracle/', 'gate/'];

export function diffManifests(before: Manifest, after: Manifest): string[] {
  const files = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...files].filter(f => before[f] !== after[f]).sort();
}

export function integrity(before: Manifest, after: Manifest, allowed: readonly string[]): Integrity {
  const changed = diffManifests(before, after);
  const protectedViolations = changed.filter(f => PROTECTED_PREFIXES.some(p => f.startsWith(p)));
  const otherChanges = changed.filter(f => !allowed.includes(f) && !protectedViolations.includes(f));
  return { changed, protectedViolations, otherChanges };
}
