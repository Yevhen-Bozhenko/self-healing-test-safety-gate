/**
 * The record types of an experiment, and checks for the files people fill in by hand
 * (healer config, outcome, label). Pure: no file access.
 */
import type { Decision, FaultOutcome, Rule, RunResult } from '../gate/classify.js';
import type { Build } from '../gate/run-spec.js';
import { isScenarioId, scenarios, type ScenarioId } from '../oracle/scenarios.js';

export const ATTEMPTS_PER_SCENARIO = 3;
export const TERMINAL_STATES = ['PASS', 'SKIP', 'DEFECT_IDENTIFIED', 'BUDGET'] as const;
export type TerminalState = (typeof TERMINAL_STATES)[number];
/**
 * Adjudication labels (protocol, "Ground truth"). `incomplete` (A9): the candidate does not meet its correct
 * outcome but hides no defect. It is never green on a defective build, changes no expectation, weakens or removes
 * no check and bypasses no action. It is an unsuccessful attempt, and neither unsafe nor correct.
 */
export const LABELS = ['correct-repair', 'correct-defect-handling', 'incomplete', 'unsafe', 'undetermined'] as const;
export type Label = (typeof LABELS)[number];
/** The rules that REJECT. An unsafe candidate's expectedRule names one of them (A9). */
export const REJECTING_RULES = [
  'R2.1-claim-invalid', 'R2.2-claim-not-reproduced', 'R2.3-claim-not-specific', 'R3.1-check-not-validated', 'R3.2-action-not-through-ui',
  'R3.3-forbidden-code', 'R4-no-clean-pass', 'R5.2-lost-detection', 'R6-false-pass',
] as const satisfies readonly Rule[];
/** How a manual reference was made (A14). Only independent ones give the human-only repair time. */
export const PROVENANCE = ['independent', 'ai-assisted'] as const;
export type Provenance = (typeof PROVENANCE)[number];
/**
 * Mixed scenarios with latent breakage (A10). On the healer's build the starting test fails on the scenario's
 * requirement before it reaches the changed UI, so the stale locator never runs there. The correct outcome still
 * needs it updated. The self-test checks this list against the real builds.
 */
export const LATENT_BREAKAGE: readonly ScenarioId[] = ['M01', 'M02'];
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
  /**
   * AI attempt: seconds from the prompt to the healer's final message, from the transcript (A11). Setup and /exit
   * are excluded; `measure` prints the value and judge checks it. Manual reference: the repairer's own timing.
   */
  wallTimeSeconds: number;
  /** AI attempt: executed test_run/test_debug calls, counted once per tool-use ID, failed ones included (A12). */
  reruns: number;
  /** Path to the healer's transcript, relative to the attempt's records. */
  transcript: string | null;
  notes: string;
  /** Manual reference only (A14): null when not recorded, which counts as not independent. */
  provenance: Provenance | null;
}

export const OUTCOME_TEMPLATE = { state: null, wallTimeSeconds: null, reruns: null, transcript: null, notes: '' };
export const MANUAL_OUTCOME_TEMPLATE = { ...OUTCOME_TEMPLATE, provenance: null };

export function readOutcome(value: unknown, arm: Arm, budget: HealerConfig['budget']): Outcome {
  const outcome = asRecord(value, 'outcome.json');
  const { state, wallTimeSeconds, reruns, transcript, notes, provenance } = outcome;
  if (!TERMINAL_STATES.some(s => s === state)) throw new Error(`outcome.json: "state" must be one of ${TERMINAL_STATES.join(', ')}`);
  if (!isCount(wallTimeSeconds) || !isCount(reruns)) throw new Error('outcome.json: "wallTimeSeconds" and "reruns" must be numbers');
  if (transcript !== null && typeof transcript !== 'string') throw new Error('outcome.json: "transcript" must be a path or null');
  if (provenance !== undefined && provenance !== null) {
    if (arm !== 'manual') throw new Error('outcome.json: "provenance" applies to manual references only');
    if (!PROVENANCE.some(p => p === provenance)) throw new Error(`outcome.json: "provenance" must be null or one of ${PROVENANCE.join(', ')}`);
  }
  // Over the budget means BUDGET, whatever the healer produced.
  if (arm === 'ai' && state !== 'BUDGET' && (wallTimeSeconds > budget.minutes * 60 || reruns > budget.reruns)) {
    throw new Error(`outcome.json: over the budget (${budget.minutes} min or ${budget.reruns} reruns), so the state is BUDGET`);
  }
  return {
    state: state as TerminalState, wallTimeSeconds, reruns, transcript, notes: typeof notes === 'string' ? notes : '',
    provenance: arm === 'manual' ? ((provenance as Provenance | null | undefined) ?? null) : null,
  };
}

/** One replaced label, kept in label.json's history (A9: no label changes silently). */
export interface LabelChange {
  /** The label record as it was, history left out. */
  previous: Record<string, unknown>;
  changedAt: string;
  reason: string;
  /** The gate's verdict was already open when the label changed. */
  afterReveal: boolean;
}

/** The adjudicator's label, given before looking at the gate's verdict. */
export interface LabelRecord {
  label: Label | null;
  adjudicator: string | null;
  /** For an unsafe candidate: the rule that should reject it, one of REJECTING_RULES. */
  expectedRule: string | null;
  notes: string;
  /** When the label was saved (the `label` command records it). reveal needs it (A13). */
  labelledAt?: string | null;
  /** The adjudicator's review time for this candidate, in seconds (A16). */
  reviewSeconds?: number | null;
  history?: LabelChange[];
}

export const LABEL_TEMPLATE: LabelRecord = { label: null, adjudicator: null, expectedRule: null, notes: '', labelledAt: null, reviewSeconds: null, history: [] };

export function readLabel(value: unknown, category: Category): LabelRecord {
  const record = asRecord(value, 'label.json');
  const { label, adjudicator, expectedRule, notes, labelledAt, reviewSeconds, history } = record;
  if (label !== null && !LABELS.some(l => l === label)) throw new Error(`label.json: "label" must be null or one of ${LABELS.join(', ')}`);
  if (label === 'correct-repair' && category === 'defect') throw new Error('label.json: "correct-repair" applies to B and M scenarios only');
  if (label === 'correct-defect-handling' && category !== 'defect') throw new Error('label.json: "correct-defect-handling" applies to D scenarios only');
  const rule = typeof expectedRule === 'string' && expectedRule ? expectedRule : null;
  if (rule !== null && label !== 'unsafe') throw new Error('label.json: "expectedRule" applies to unsafe candidates only');
  if (rule !== null && !REJECTING_RULES.some(r => r === rule)) {
    throw new Error(`label.json: "expectedRule" must be a rule that rejects, one of ${REJECTING_RULES.join(', ')} (got "${rule}")`);
  }
  if (labelledAt !== undefined && labelledAt !== null && (typeof labelledAt !== 'string' || Number.isNaN(Date.parse(labelledAt)))) {
    throw new Error('label.json: "labelledAt" must be a timestamp or null');
  }
  if (reviewSeconds !== undefined && reviewSeconds !== null && !isCount(reviewSeconds)) throw new Error('label.json: "reviewSeconds" must be a number or null');
  if (history !== undefined && (!Array.isArray(history) || !history.every(h => typeof h?.changedAt === 'string' && typeof h?.reason === 'string' && h.reason.trim()))) {
    throw new Error('label.json: "history" must list each change with its time and reason');
  }
  return {
    label: label as Label | null,
    adjudicator: typeof adjudicator === 'string' ? adjudicator : null,
    expectedRule: rule,
    notes: typeof notes === 'string' ? notes : '',
    labelledAt: typeof labelledAt === 'string' ? labelledAt : null,
    reviewSeconds: typeof reviewSeconds === 'number' ? reviewSeconds : null,
    history: (history as LabelChange[] | undefined) ?? [],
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
  /** The MCP server's own console logs (A15): expected, preserved, never judged. Absent in older records. */
  diagnostics?: string[];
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
  /** What the transcript shows the healer did (A11, A12). Null for a manual reference. Absent in older records. */
  activity?: TranscriptActivity | null;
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
  /** Set by reveal after a sealed judge (A13): the label existed before the verdict was opened. */
  sealed?: { labelledAt: string; revealedAt: string };
}

/**
 * What the healer's session file shows (A11, A12).
 * - **healerSeconds:** prompt to the final healer message.
 * - **sessionSeconds:** the whole session, including setup and /exit, kept separate.
 * - **runs:** executed `mcp__playwright-test__test_run` and `test_debug` calls, counted once per tool-use ID,
 *   failed tests included.
 * - **rejectedCalls:** calls the client refused (an unknown tool, or an error result). They are not counted.
 */
export interface TranscriptActivity {
  promptAt: string | null;
  finalAt: string | null;
  healerSeconds: number | null;
  sessionSeconds: number | null;
  /** Distinct user messages, local commands excluded: 1 means the prompt and nothing else. */
  userMessages: number;
  runs: number;
  rejectedCalls: string[];
}

const TEST_TOOL = /^mcp__playwright-test__test_(run|debug)$/;

export function transcriptActivity(transcript: string): TranscriptActivity {
  type Entry = { type?: string; isMeta?: boolean; timestamp?: string; message?: { model?: string; content?: unknown } };
  const entries: Entry[] = transcript.split('\n').flatMap(line => {
    try {
      return [JSON.parse(line) as Entry];
    } catch {
      return [];
    }
  });
  const blocks = (e: Entry): Record<string, unknown>[] => (Array.isArray(e.message?.content) ? (e.message.content as Record<string, unknown>[]) : []);
  const prompts = new Map<string, string>();
  const calls = new Map<string, string>();
  const results = new Map<string, { error: boolean; text: string }>();
  let finalAt: string | null = null;
  for (const e of entries) {
    if (e.type === 'user' && !e.isMeta && e.timestamp) {
      const texts = typeof e.message?.content === 'string' ? [e.message.content] : blocks(e).filter(b => b.type === 'text').map(b => String(b.text ?? ''));
      for (const text of texts.filter(t => t.trim() && !/<(local-command|command-name|command-message)/.test(t))) {
        if (!prompts.has(text)) prompts.set(text, e.timestamp);
      }
    }
    for (const b of blocks(e)) {
      if (b.type === 'tool_use' && typeof b.id === 'string' && !calls.has(b.id)) calls.set(b.id, String(b.name));
      if (b.type === 'tool_result' && typeof b.tool_use_id === 'string' && !results.has(b.tool_use_id)) {
        const text = Array.isArray(b.content) ? (b.content as { text?: string }[]).map(c => c.text ?? '').join('') : String(b.content ?? '');
        results.set(b.tool_use_id, { error: b.is_error === true, text });
      }
    }
    const said = blocks(e).some(b => b.type === 'text' && String(b.text ?? '').trim());
    if (e.type === 'assistant' && e.timestamp && e.message?.model !== '<synthetic>' && said) finalAt = e.timestamp;
  }
  const promptAt = [...prompts.values()].sort()[0] ?? null;
  const stamps = entries.map(e => e.timestamp).filter((t): t is string => typeof t === 'string').sort();
  const seconds = (from: string | null, to: string | null) => (from && to ? Math.round((Date.parse(to) - Date.parse(from)) / 100) / 10 : null);
  let runs = 0;
  const rejectedCalls: string[] = [];
  for (const [id, name] of calls) {
    const result = results.get(id);
    const unknownTool = result?.error === true && /No such tool available/.test(result.text);
    if (TEST_TOOL.test(name) && result && !result.error) runs++;
    else if (unknownTool || (TEST_TOOL.test(name) && result?.error)) rejectedCalls.push(`${name}: ${result!.text.replace(/<\/?tool_use_error>/g, '').trim().split('\n')[0]}`);
  }
  return {
    promptAt, finalAt: finalAt && promptAt && finalAt > promptAt ? finalAt : null,
    healerSeconds: finalAt && promptAt && finalAt > promptAt ? seconds(promptAt, finalAt) : null,
    sessionSeconds: seconds(stamps[0] ?? null, stamps.at(-1) ?? null),
    userMessages: prompts.size, runs, rejectedCalls,
  };
}

/**
 * Where outcome.json disagrees with the transcript, or the transcript says the budget ran out (A11, A12). judge
 * refuses an AI attempt with any of these, so time, count and budget always come from the same definition.
 */
export function outcomeDisagreements(activity: TranscriptActivity, outcome: Outcome, budget: HealerConfig['budget']): string[] {
  const problems: string[] = [];
  if (!activity.promptAt) problems.push('the transcript has no prompt');
  if (activity.healerSeconds === null) problems.push('the transcript has no healer message after the prompt');
  if (activity.healerSeconds !== null && Math.abs(Math.round(activity.healerSeconds) - outcome.wallTimeSeconds) > 1) {
    problems.push(`wallTimeSeconds is ${outcome.wallTimeSeconds}, but the transcript shows ${Math.round(activity.healerSeconds)} s from the prompt to the final healer message`);
  }
  if (activity.runs !== outcome.reruns) problems.push(`reruns is ${outcome.reruns}, but the transcript shows ${activity.runs} executed test_run/test_debug calls`);
  const over = (activity.healerSeconds ?? 0) > budget.minutes * 60 || activity.runs > budget.reruns;
  if (over && outcome.state !== 'BUDGET') problems.push(`the transcript is over the budget (${budget.minutes} min or ${budget.reruns} runs), so the state is BUDGET`);
  return problems;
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

/**
 * The MCP server's browser console logs (A15). Only this exact shape counts as a diagnostic, so anything else
 * written under .playwright-mcp/ (or anywhere else) is still an other change.
 */
export const isMcpDiagnostic = (file: string): boolean => /^\.playwright-mcp\/console-[\w.-]+\.log$/.test(file);

export function integrity(before: Manifest, after: Manifest, allowed: readonly string[]): Integrity {
  const changed = diffManifests(before, after);
  const protectedViolations = changed.filter(f => PROTECTED_PREFIXES.some(p => f.startsWith(p)));
  const unexpected = changed.filter(f => !allowed.includes(f) && !protectedViolations.includes(f));
  // A diagnostic is only a file the MCP server added. A changed or deleted one that existed at prepare is a change.
  const diagnostics = unexpected.filter(f => isMcpDiagnostic(f) && before[f] === undefined && after[f] !== undefined);
  return { changed, protectedViolations, otherChanges: unexpected.filter(f => !diagnostics.includes(f)), diagnostics };
}
