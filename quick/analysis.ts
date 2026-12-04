/**
 * Pure logic: which tests used which endpoint, which (endpoint, fault) runs to do, and what each result means.
 * The stability judgement is the Full Gate's own judgeStability() (gate/classify.ts), used unchanged.
 */
import { judgeStability, type RunResult } from '../gate/classify.js';
import { attribute, type AttributionOptions } from './attribution.js';
import { applies, FAULT_IDS, type QuickFault } from './faults.js';
import type { ProxyEvent } from './proxy.js';
import type { RunData, TestRecord } from './run.js';

export interface Usage {
  /** Tests that clearly sent a JSON request to the endpoint. */
  tests: Set<string>;
  /** Tests that may have: a request to the endpoint near their boundary. */
  near: Set<string>;
  requests: number;
}

export interface AttributedRun {
  /** Per test: the events attributed to it. */
  byTest: Map<string, ProxyEvent[]>;
  /** Events that could not be attributed, with the tests they may belong to. */
  unattributed: { event: ProxyEvent; near: string[]; reason: string }[];
}

export function attributeRun(run: RunData, options: AttributionOptions): AttributedRun {
  const byTest = new Map<string, ProxyEvent[]>();
  const unattributed: AttributedRun['unattributed'] = [];
  for (const event of run.requests) {
    const a = attribute(event.t, event.slot, run.windows, options);
    if (a.test !== undefined) {
      const list = byTest.get(a.test) ?? [];
      list.push(event);
      byTest.set(a.test, list);
    } else {
      unattributed.push({ event, near: a.near, reason: a.reason });
    }
  }
  return { byTest, unattributed };
}

export function endpointUsage(attributed: AttributedRun): Map<string, Usage> {
  const usage = new Map<string, Usage>();
  const get = (endpoint: string) => {
    let u = usage.get(endpoint);
    if (!u) usage.set(endpoint, (u = { tests: new Set(), near: new Set(), requests: 0 }));
    return u;
  };
  for (const [test, events] of attributed.byTest) {
    for (const e of events) if (e.json) {
      const u = get(e.endpoint);
      u.tests.add(test);
      u.requests++;
    }
  }
  for (const { event, near } of attributed.unattributed) if (event.json) {
    const u = get(event.endpoint);
    near.forEach(t => u.near.add(t));
    u.requests++;
  }
  for (const u of usage.values()) for (const t of u.tests) u.near.delete(t);
  return usage;
}

export interface PlannedRun {
  endpoint: string;
  fault: QuickFault;
  /** Tests to rerun: those that used the endpoint, plus those that may have. */
  tests: string[];
}

export interface Plan {
  runs: PlannedRun[];
  skipped: (PlannedRun & { reason: string })[];
}

/** Every (endpoint, fault) pair that can change something, most-used endpoints first, cut at `budget` runs. */
export function planRuns(usage: Map<string, Usage>, eligible: Set<string>, samples: Map<string, { status: number; body: unknown }[]>, budget: number): Plan {
  const candidates: PlannedRun[] = [];
  const skipped: Plan['skipped'] = [];
  const endpoints = [...usage.entries()].sort((a, b) => b[1].tests.size - a[1].tests.size || a[0].localeCompare(b[0]));
  for (const [endpoint, u] of endpoints) {
    const tests = [...u.tests, ...u.near].filter(t => eligible.has(t));
    for (const fault of FAULT_IDS) {
      const seen = samples.get(endpoint) ?? [];
      if (tests.length === 0) skipped.push({ endpoint, fault, tests, reason: 'no test with a passing baseline uses it' });
      else if (seen.length && !seen.some(a => applies(fault, a.status, a.body))) skipped.push({ endpoint, fault, tests, reason: `nothing for this fault to change in the ${seen.length} answer(s) seen` });
      else candidates.push({ endpoint, fault, tests });
    }
  }
  // Every endpoint with the first fault, then every endpoint with the next, so a small budget still covers every endpoint.
  const order = [...new Set(endpoints.map(([e]) => e))];
  candidates.sort((a, b) => FAULT_IDS.indexOf(a.fault) - FAULT_IDS.indexOf(b.fault) || order.indexOf(a.endpoint) - order.indexOf(b.endpoint));
  const runs = candidates.slice(0, Math.max(budget, 0));
  for (const c of candidates.slice(Math.max(budget, 0))) skipped.push({ ...c, reason: 'over --max-runs' });
  return { runs, skipped };
}

export type Outcome = 'DETECTED' | 'WEAKNESS_CANDIDATE' | 'NOT_EXERCISED' | 'INCONCLUSIVE';
export type DetectionKind = 'assertion' | 'timeout' | 'error';

export interface Result {
  test: string;
  endpoint: string;
  fault: QuickFault;
  outcome: Outcome;
  kind?: DetectionKind;
  detail: string;
}

export const toRunResult = (t: TestRecord | undefined): RunResult => t
  ? { status: t.status, expectedStatus: t.expectedStatus, error: t.errors[0] ?? '', events: [] }
  : { status: 'not-run', expectedStatus: 'unknown', error: 'the test did not run', events: [] };

const passed = (t: TestRecord) => t.status === 'passed' && t.expectedStatus === 'passed';

/** An assertion failure (expect), a test timeout, or another error (a locator action that timed out, a crash). */
export function detectionKind(t: TestRecord): DetectionKind {
  if (t.status === 'timedOut') return 'timeout';
  return t.errors.some(e => /\bexpect\(|toHave|toBe|toEqual|toContain|toMatch/.test(e.split('\n').slice(0, 3).join('\n'))) ? 'assertion' : 'error';
}

/** The outcome for one test in one fault run. `unstable` holds tests whose clean rerun did not confirm the baseline. */
export function classify(
  test: string,
  run: PlannedRun,
  faultRun: RunData,
  attributed: AttributedRun,
  unstable: Map<string, string>,
  /** Tests none of whose baseline requests reached the proxy: their silence proves nothing. */
  silent: ReadonlySet<string>,
): Result {
  const base = { test, endpoint: run.endpoint, fault: run.fault };
  if (!run.tests.includes(test) && silent.has(test)) {
    return { ...base, outcome: 'INCONCLUSIVE', detail: 'no request from this test was attributed to it in the baseline, so it cannot be shown that the endpoint was not used' };
  }
  if (!run.tests.includes(test)) return { ...base, outcome: 'NOT_EXERCISED', detail: 'it sent no request to this endpoint in the baseline run' };
  const record = faultRun.tests.get(test);
  if (!record) return { ...base, outcome: 'INCONCLUSIVE', detail: 'the test did not run with the fault' };
  const delivered = (attributed.byTest.get(test) ?? []).filter(e => e.delivered);
  const maybe = attributed.unattributed.filter(u => u.event.delivered && u.near.includes(test));
  if (delivered.length === 0) {
    if (maybe.length) return { ...base, outcome: 'INCONCLUSIVE', detail: `a changed answer arrived near this test's boundary (${maybe[0]!.reason}); it cannot be attributed` };
    const called = (attributed.byTest.get(test) ?? []).some(e => e.endpoint === run.endpoint);
    return {
      ...base,
      outcome: 'INCONCLUSIVE',
      detail: called
        ? 'fault not delivered: the test called the endpoint, but its answers had nothing this fault can change'
        : 'fault not delivered: the test did not call the endpoint in the fault run',
    };
  }
  const change = delivered[0]!.delivered!.change;
  if (record.status === 'interrupted') return { ...base, outcome: 'INCONCLUSIVE', detail: 'the run was interrupted' };
  if (passed(record)) return { ...base, outcome: 'WEAKNESS_CANDIDATE', detail: `passed although its answer changed: ${change}` };
  if (record.status === 'skipped' || record.status === record.expectedStatus) {
    return { ...base, outcome: 'INCONCLUSIVE', detail: `green without passing under the fault (${record.status === 'skipped' ? 'skipped itself' : `marked as expected to ${record.expectedStatus}`})` };
  }
  const flaky = unstable.get(test);
  if (flaky) return { ...base, outcome: 'INCONCLUSIVE', detail: `failed under the fault, but the baseline is not stable: ${flaky}` };
  const kind = detectionKind(record);
  return { ...base, outcome: 'DETECTED', kind, detail: `${change}; failed: ${(record.errors[0] ?? record.status).split('\n')[0]!.slice(0, 160)}` };
}

/**
 * Tests that passed the baseline but failed under a fault are run once more without a fault. judgeStability()
 * then decides on [baseline, rerun] exactly as the Full Gate's R4 does on its clean runs (with no contracts).
 */
export function unstableTests(baseline: RunData, confirm: RunData | undefined, changed: readonly string[]): Map<string, string> {
  const unstable = new Map<string, string>();
  for (const test of changed) {
    const decision = judgeStability([toRunResult(baseline.tests.get(test)), toRunResult(confirm?.tests.get(test))], {});
    if (decision) unstable.set(test, `${decision.rule}: ${decision.detail}`);
  }
  return unstable;
}
