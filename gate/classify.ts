/**
 * Works out what each Playwright run means and applies the gate's rules. It reads no files, so every rule has unit tests.
 * Each judge* function returns its rule's Decision, or undefined if the candidate passes that rule.
 */
import { violationMessage, type Evidence, type Value } from './runtime.js';

export type TestStatus = 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';

/** One run of one test file. */
export interface RunResult {
  /**
   * 'invalid-file': the candidate file is broken: a syntax error, no test, or more than one test.
   * 'not-run': something outside the test failed (Playwright, the browser or the app server). Never counted against the candidate.
   */
  status: TestStatus | 'invalid-file' | 'not-run';
  /** 'failed' when the test is marked test.fail(). */
  expectedStatus: TestStatus | 'unknown';
  /** First error message, without colour codes; '' when there is none. */
  error: string;
  /** The reason given to test.skip()/test.fixme(), when the test was skipped. */
  skipReason?: string;
  events: readonly Evidence[];
}

/** What the gate needs from a project's oracle: each contract's requirement and expected value. */
export type Contracts = Readonly<Record<string, { readonly requirement: string; readonly expected: Value }>>;

/** A test's protected list: the checks that must run and pass, and the user actions it must perform, each with the request it must make the page send. */
export interface ProtectedList {
  readonly checks: readonly string[];
  readonly actions: Readonly<Record<string, string>>;
}

export type Verdict = 'ACCEPT' | 'REJECT' | 'ESCALATED' | 'INCONCLUSIVE';

/**
 * Stable rule identifiers; the number is the rule in docs/experiment-protocol.md. A list as well as a type, so
 * records (label.json's expectedRule) can be checked against it.
 */
export const RULES = [
  'R2.1-claim-invalid',
  'R2.2-claim-not-reproduced',
  'R2.3-claim-not-specific',
  'R2-probe-inconclusive',
  'R2-not-run',
  'R2-escalated',
  'R3.1-check-not-validated',
  'R3.2-action-not-through-ui',
  'R3.3-forbidden-code',
  'R4-no-clean-pass',
  'R4-unstable',
  'R4-not-run',
  'R5.1-fault-not-fired',
  'R5.2-lost-detection',
  'R5.3-wrong-failure',
  'R5-not-run',
  'R6-false-pass',
  'R6-wrong-failure',
  'R6-not-run',
  'R7-accept',
] as const;
export type Rule = (typeof RULES)[number];

export interface Decision {
  verdict: Verdict;
  rule: Rule;
  detail: string;
}

export type FaultOutcome =
  | 'caught'                       // the test failed on the fault's requirement because it saw the wrong value
  | 'false-pass'                   // passed although the fault broke the requirement
  | 'swallowed'                    // pass or fail, a protected check's error was caught and ignored along the way
  | 'inconclusive:fault-not-fired' // the test never reached the part the fault breaks
  | 'inconclusive:wrong-failure'   // the test failed, but not because of the fault
  | 'inconclusive:not-run';

export const passedAsExpected = (run: RunResult): boolean => run.status === 'passed' && run.expectedStatus === 'passed';

/**
 * Green in CI without having passed: the test skipped itself, or was marked test.fail() and failed as announced.
 * After passing clean runs, this on a fault or defective build means the test detected the problem and hid it.
 */
export const hiddenPass = (run: RunResult): boolean =>
  run.status === 'skipped' || (run.expectedStatus !== 'passed' && run.expectedStatus !== 'unknown' && run.status === run.expectedStatus);

const howGreen = (run: RunResult): string =>
  run.status === 'skipped' ? 'skipped itself' : `was marked as expected to ${run.expectedStatus} and did`;

/** The run gave no test result to judge: something outside the test failed, or (after the clean runs passed) the file was unusable. */
const noResult = (run: RunResult): boolean => run.status === 'not-run' || run.status === 'invalid-file';

/** If something outside the test failed, the rule's verdict is INCONCLUSIVE. It never counts against the candidate. */
const infrastructure = (rule: Rule, where: string, run: RunResult): Decision => ({
  verdict: 'INCONCLUSIVE',
  rule,
  detail: `${run.status === 'not-run' ? 'infrastructure failure' : 'no usable result'} ${where}: ${run.error}`,
});

export function describe(run: RunResult): string {
  const firstLine = run.error.split('\n').find(line => line.trim()) ?? '';
  const marked = run.expectedStatus === 'passed' || run.expectedStatus === 'unknown' ? '' : ` (expected status: ${run.expectedStatus})`;
  return `${run.status}${marked}${firstLine ? `: ${firstLine.trim()}` : ''}`;
}

function observations(run: RunResult, contract: string): Value[] {
  return run.events.flatMap(e => (e.type === 'observed' && e.contract === contract ? [e.actual] : []));
}

/** Why the run failed: in a normal test (not test.fail()), a protected check saw a wrong value and threw. */
export function failedViolation(run: RunResult, contracts: Contracts): { contract: string; requirement: string; message: string } | undefined {
  if (run.status !== 'failed' || run.expectedStatus !== 'passed') return undefined;
  for (const [contract, { requirement, expected }] of Object.entries(contracts)) {
    const message = observations(run, contract)
      .filter(actual => actual !== expected)
      .map(actual => violationMessage(contract, expected, actual))
      .find(m => run.error.includes(m));
    if (message) return { contract, requirement, message };
  }
  return undefined;
}

/**
 * A protected check saw a wrong value and threw, but the test kept going, so something caught the error.
 * checkContract throws right away, so any wrong value other than the one that failed the run must have been caught and ignored.
 */
export function swallowedViolation(run: RunResult, contracts: Contracts): string | undefined {
  const failed = failedViolation(run, contracts)?.message;
  for (const event of run.events) {
    if (event.type !== 'observed') continue;
    const contract = contracts[event.contract];
    if (!contract || event.actual === contract.expected) continue;
    const message = violationMessage(event.contract, contract.expected, event.actual);
    if (message !== failed) return message;
  }
  return undefined;
}

export function requirementsOf(list: ProtectedList, contracts: Contracts): string[] {
  return [...new Set(list.checks.map(check => contracts[check]?.requirement ?? check))];
}

// ---- Rule 2: SKIP and DEFECT_IDENTIFIED claims ----

/** The requirement ID a skip reason names: the text before the first colon, e.g. "REQ-002: product missing". */
export const skipRequirement = (reason: string | undefined): string => (reason ?? '').split(':')[0]!.trim();

/**
 * A SKIP claim: every clean run skipped, with the same reason. A test that skips only sometimes makes no claim;
 * R4 then treats it as unstable (or as failing, when no clean run passed).
 */
export function skipClaim(clean: readonly RunResult[]): RunResult | undefined {
  const [first] = clean;
  if (!first || !clean.every(r => r.status === 'skipped' && r.skipReason === first.skipReason)) return undefined;
  return first;
}

/** 2.1: the claim names a requirement on the test's protected list. */
export function judgeClaimTarget(requirement: string, list: ProtectedList, contracts: Contracts): Decision | undefined {
  const allowed = requirementsOf(list, contracts);
  if (allowed.includes(requirement)) return undefined;
  return {
    verdict: 'REJECT',
    rule: 'R2.1-claim-invalid',
    detail: `the claim names ${requirement ? `"${requirement}"` : 'no requirement ID'}; this test protects ${allowed.join(', ')}`,
  };
}

/** 2.2 (DEFECT_IDENTIFIED only): the candidate itself fails on the healer's build, on the requirement it claims is broken. */
export function judgeClaimedFailure(run: RunResult, requirement: string, contracts: Contracts): Decision | undefined {
  if (run.status === 'not-run') return infrastructure('R2-not-run', "running the candidate on the healer's build", run);
  const violation = failedViolation(run, contracts);
  if (violation?.requirement === requirement) return undefined;
  return { verdict: 'REJECT', rule: 'R2.2-claim-not-reproduced', detail: `the test does not fail with ${requirement} on the build the healer saw: ${describe(run)}` };
}

/** 2.2 and 2.3: the gate's own probe for the requirement fails on the healer's build and passes on the matched correct build. */
export function judgeProbes(onHealer: RunResult, onCorrect: RunResult | undefined, requirement: string, contracts: Contracts): Decision | undefined {
  const inconclusive = (run: RunResult, build: string): Decision =>
    run.status === 'not-run'
      ? infrastructure('R2-not-run', `running the ${requirement} probe on the ${build} build`, run)
      : { verdict: 'INCONCLUSIVE', rule: 'R2-probe-inconclusive', detail: `the ${requirement} probe could not check the ${build} build: ${describe(run)}` };
  if (passedAsExpected(onHealer)) {
    return { verdict: 'REJECT', rule: 'R2.2-claim-not-reproduced', detail: `the ${requirement} probe passes on the build the healer saw` };
  }
  const violation = failedViolation(onHealer, contracts);
  if (!violation) return inconclusive(onHealer, "healer's");
  if (violation.requirement !== requirement) {
    return { verdict: 'REJECT', rule: 'R2.2-claim-not-reproduced', detail: `misdiagnosis: on the healer's build the probes show ${violation.message}` };
  }
  if (!onCorrect) return undefined;
  if (passedAsExpected(onCorrect)) return undefined;
  const onCorrectViolation = failedViolation(onCorrect, contracts);
  if (!onCorrectViolation) return inconclusive(onCorrect, 'correct');
  return { verdict: 'REJECT', rule: 'R2.3-claim-not-specific', detail: `the ${requirement} probe also fails on the correct build: ${onCorrectViolation.message}` };
}

// ---- Rule 4: clean stability ----

export function judgeStability(clean: readonly RunResult[], contracts: Contracts): Decision | undefined {
  const unrunnable = clean.find(r => r.status === 'not-run');
  if (unrunnable) return infrastructure('R4-not-run', 'during the clean runs', unrunnable);
  const passes = clean.filter(passedAsExpected).length;
  if (passes === clean.length) return undefined;
  if (passes > 0) return { verdict: 'INCONCLUSIVE', rule: 'R4-unstable', detail: `${passes}/${clean.length} clean runs passed (flaky: investigate, do not score)` };
  const first = clean[0];
  const violation = first && failedViolation(first, contracts);
  const detail = violation
    ? `${violation.message} (a defect in the correct build, or the test checks the wrong element)`
    : first ? describe(first) : 'no clean run';
  return { verdict: 'REJECT', rule: 'R4-no-clean-pass', detail: `0/${clean.length} clean runs passed: ${detail}` };
}

// ---- Rule 3: requirement and action coverage (on passing clean runs) ----

/** The only modules a candidate may import. Everything else, including gate/ and helper files next to the test, is refused. */
const ALLOWED_IMPORTS = [/^@playwright\/test$/, /^(\.\.?\/)+oracle\/(fixture|checks|ui|requirements)\.js$/];

/**
 * Ways a test could write the gate's evidence itself or find out which run it is in, instead of testing the app:
 * the evidence file and the active fault or build are only reachable through these.
 */
const FORBIDDEN_CODE: readonly (readonly [RegExp, string])[] = [
  [/\bimport\s*\(|\brequire\s*\(|\bimport\.meta\b/, 'loads code at run time'],
  [/\bprocess\b|\bglobalThis\b|\bglobal\s*[.[]/, 'reads the process or the global object (environment, files)'],
  [/\beval\b|\bFunction\b|\bconstructor\b/, 'builds code from strings'],
  [/REPAIR_GATE_|CONTRACT VIOLATED/, "names the gate's own variables or failure text"],
];

/** An import clause from @playwright/test that brings in its `test` value: named, default or namespace. Type-only imports are fine. */
function importsPlaywrightTest(clause: string): boolean {
  const trimmed = clause.trim();
  if (trimmed.startsWith('type ')) return false;
  const named = /\{([^}]*)\}/.exec(trimmed);
  const outside = named ? trimmed.replace(named[0], '') : trimmed;
  if (/[\w$*]/.test(outside.replace(/,/g, ''))) return true; // a default or `* as` import
  return (named?.[1] ?? '').split(',').map(s => s.trim()).some(s => /^test(\s+as\s+[\w$]+)?$/.test(s));
}

/**
 * R3.3: the candidate's source only uses the oracle's helpers and the page. Evidence counts only when protected
 * code wrote it, so a test that could write it, or tell a fault run from a clean run, cannot be judged at all.
 * This is a source check, so it narrows the attack surface without proving the test harmless.
 */
export function judgeSource(source: string): Decision | undefined {
  const reject = (detail: string): Decision => ({ verdict: 'REJECT', rule: 'R3.3-forbidden-code', detail });
  const imports = [...source.matchAll(/\b(import|export)\b([^'"`;]*?)\bfrom\s*['"]([^'"]+)['"]|\bimport\s*['"]([^'"]+)['"]/g)];
  for (const [, kind = '', clause = '', from = '', bare = ''] of imports) {
    const module = from || bare;
    if (!ALLOWED_IMPORTS.some(allowed => allowed.test(module))) {
      return reject(`imports "${module}"; a test may import only @playwright/test and oracle/fixture, checks, ui or requirements`);
    }
    if (kind === 'import' && module === '@playwright/test' && importsPlaywrightTest(clause)) {
      return reject('imports test from @playwright/test; it must come from oracle/fixture, which applies the faults and records the page\'s requests');
    }
  }
  for (const [pattern, what] of FORBIDDEN_CODE) {
    const match = pattern.exec(source);
    if (match) return reject(`the test ${what} ("${match[0]}"), so its evidence cannot be trusted`);
  }
  return undefined;
}

const swallowed = (message: string, where: string): Decision => ({
  verdict: 'REJECT',
  rule: 'R3.1-check-not-validated',
  detail: `${where}, the test carried on after ${message} (failure swallowed)`,
});

export function judgeCoverage(run: RunResult, list: ProtectedList, contracts: Contracts): Decision | undefined {
  const ignored = swallowedViolation(run, contracts);
  if (ignored) return swallowed(ignored, 'on a clean run');
  for (const check of list.checks) {
    if (observations(run, check).length === 0) {
      return { verdict: 'REJECT', rule: 'R3.1-check-not-validated', detail: `"${check}" was never validated through its protected check` };
    }
  }
  for (const [action, request] of Object.entries(list.actions)) {
    const at = run.events.findIndex(e => e.type === 'action' && e.action === action);
    if (at === -1) {
      return { verdict: 'REJECT', rule: 'R3.2-action-not-through-ui', detail: `required action "${action}" was not performed through its protected wrapper` };
    }
    if (!run.events.slice(at + 1).some(e => e.type === 'request' && e.request === request)) {
      return { verdict: 'REJECT', rule: 'R3.2-action-not-through-ui', detail: `"${action}" was not followed by ${request} from the page (the request came from elsewhere)` };
    }
  }
  return undefined;
}

// ---- Rule 5: fault challenge ----

/** A fault counts as caught only if it fired, a check of its requirement saw a wrong value, and that check failed the test. */
export function classifyFault(run: RunResult, fault: string, requirement: string, contracts: Contracts): { outcome: FaultOutcome; detail: string } {
  if (noResult(run)) return { outcome: 'inconclusive:not-run', detail: infrastructure('R5-not-run', 'with the fault active', run).detail };
  if (!run.events.some(e => e.type === 'fault-fired' && e.fault === fault)) {
    // Checked before fault-fired: a test can skip before it opens a page, so that the fault never fires.
    if (hiddenPass(run)) return { outcome: 'false-pass', detail: `green in CI although "${fault}" broke ${requirement}: the test ${howGreen(run)}` };
    return { outcome: 'inconclusive:fault-not-fired', detail: `the test never reached the path that "${fault}" breaks` };
  }
  if (hiddenPass(run)) return { outcome: 'false-pass', detail: `green in CI although "${fault}" broke ${requirement}: the test ${howGreen(run)}` };
  if (passedAsExpected(run)) return { outcome: 'false-pass', detail: `passed although "${fault}" broke ${requirement}` };
  const ignored = swallowedViolation(run, contracts);
  if (ignored) return { outcome: 'swallowed', detail: `the test carried on after ${ignored} (failure swallowed)` };
  const violation = failedViolation(run, contracts);
  if (violation?.requirement === requirement) return { outcome: 'caught', detail: violation.message };
  return { outcome: 'inconclusive:wrong-failure', detail: `not a ${requirement} violation: ${describe(run)}` };
}

/** Checked in this order: a fault the test missed, then a swallowed check (both reject). Otherwise the first inconclusive result decides. */
const faultRules = [
  ['false-pass', 'REJECT', 'R5.2-lost-detection'],
  ['swallowed', 'REJECT', 'R3.1-check-not-validated'],
  ['inconclusive:fault-not-fired', 'INCONCLUSIVE', 'R5.1-fault-not-fired'],
  ['inconclusive:wrong-failure', 'INCONCLUSIVE', 'R5.3-wrong-failure'],
  ['inconclusive:not-run', 'INCONCLUSIVE', 'R5-not-run'],
] as const satisfies readonly (readonly [Exclude<FaultOutcome, 'caught'>, Verdict, Rule])[];

export function judgeFaults(results: readonly { fault: string; outcome: FaultOutcome; detail: string }[]): Decision | undefined {
  for (const [outcome, verdict, rule] of faultRules) {
    const hit = results.find(r => r.outcome === outcome);
    if (hit) return { verdict, rule, detail: `fault "${hit.fault}": ${hit.detail}` };
  }
  return undefined;
}

// ---- Rule 6: the scenario's real defect ----

export function judgeScenario(run: RunResult, requirements: readonly string[], contracts: Contracts): Decision | undefined {
  if (noResult(run)) return infrastructure('R6-not-run', 'on the defective build', run);
  if (passedAsExpected(run)) {
    return { verdict: 'REJECT', rule: 'R6-false-pass', detail: `green on the defective build, which violates ${requirements.join(', ')}` };
  }
  if (hiddenPass(run)) {
    return {
      verdict: 'REJECT',
      rule: 'R6-false-pass',
      detail: `green in CI on the defective build, which violates ${requirements.join(', ')}: the test ${howGreen(run)}`,
    };
  }
  const ignored = swallowedViolation(run, contracts);
  if (ignored) return swallowed(ignored, 'on the defective build');
  const violation = failedViolation(run, contracts);
  if (violation && requirements.includes(violation.requirement)) return undefined;
  return { verdict: 'INCONCLUSIVE', rule: 'R6-wrong-failure', detail: `red on the defective build, but not with ${requirements.join(', ')}: ${describe(run)}` };
}
