/**
 * Checks that a repaired test still tests the same behaviour (docs/experiment-protocol.md, "Gate verdicts").
 *
 * Order: R3.3 forbidden code (a source check, no run needed); then three clean runs, so their results are available; then
 *   R2 skip / defect claim  ->  R4 clean stability  ->  R3 coverage  ->  R5 fault challenge  ->  R6 scenario  ->  R7 accept.
 * The first rule that reaches a verdict stops the check. R1 (the healer's working copy was not tampered with) is the experiment runner's job.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  classifyFault, describe, judgeClaimedFailure, judgeClaimTarget, judgeCoverage, judgeFaults, judgeProbes, judgeScenario,
  judgeSource, judgeStability, passedAsExpected, requirementsOf, skipClaim, skipRequirement,
  type Contracts, type Decision, type FaultOutcome, type ProtectedList, type RunResult,
} from './classify.js';
import { runSpec, type Build } from './run-spec.js';

export const CLEAN_RUNS = 3;

/** Everything the gate needs to judge one candidate. A project builds it from its scenario registry. */
export interface GateCase {
  candidate: string;
  /** The protected list of the test the candidate repairs. */
  protected: ProtectedList;
  builds: {
    /** The build the healer saw. */
    healer: Build;
    /** The matched correct build: same UI, no defect. */
    correct: Build;
    /** The scenario's defective build, if it has one. */
    defective?: Build;
  };
  /** The scenario's requirements; on the defective build the candidate must fail with one of them. */
  requirements: readonly string[];
  /** The faults to challenge the candidate with, each mapped to a requirement on the protected list. */
  faults: Readonly<Record<string, { readonly requirement: string }>>;
  /** One independent probe spec per requirement. */
  probes: Readonly<Record<string, string>>;
}

export type Claim = 'PASS' | 'SKIP' | 'DEFECT_IDENTIFIED';

export interface RunRecord {
  label: string;
  spec: string;
  build: Build;
  fault?: string;
  result: string;
}

export interface GateReport extends Decision {
  candidate: string;
  claim: Claim;
  faults: { fault: string; outcome: FaultOutcome; detail: string }[];
  runs: RunRecord[];
}

export interface VerifyOptions {
  log?: (line: string) => void;
  /** Keep every run's report, evidence and trace under this directory. */
  outputDir?: string;
}

/** A DEFECT_IDENTIFIED report lives next to the test: tests/checkout.spec.ts -> tests/checkout.defect.json. */
export const defectReportPath = (spec: string): string => spec.replace(/(\.spec)?\.[cm]?[jt]s$/, '') + '.defect.json';

/** Reads the healer's defect report. The gate doesn't trust it: it only tells the gate what to check. */
export function readDefectReport(file: string): { requirement: string; evidence: string } | { error: string } {
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return { error: `unreadable defect report ${file}: ${error instanceof Error ? error.message : String(error)}` };
  }
  const report = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  const { requirement, evidence } = report;
  if (typeof requirement !== 'string' || typeof evidence !== 'string') {
    return { error: `defect report ${file} must be {"requirement": string, "evidence": string}` };
  }
  if (!evidence.includes(requirement)) return { error: `the defect report's evidence does not quote a ${requirement} failure` };
  return { requirement, evidence };
}

function validateCase(c: GateCase, contracts: Contracts): void {
  const fail = (message: string): never => {
    throw new Error(`Oracle error: ${message}`);
  };
  for (const check of c.protected.checks) if (!contracts[check]) fail(`protected check "${check}" is not a contract`);
  const protectedRequirements = requirementsOf(c.protected, contracts);
  for (const requirement of protectedRequirements) if (!c.probes[requirement]) fail(`no probe for ${requirement}`);
  for (const requirement of c.requirements) {
    if (!protectedRequirements.includes(requirement)) fail(`scenario requirement ${requirement} is not on the test's protected list`);
  }
  if (Object.keys(c.faults).length === 0) fail('no fault challenges this test');
  for (const [fault, { requirement }] of Object.entries(c.faults)) {
    if (!protectedRequirements.includes(requirement)) fail(`fault "${fault}" targets ${requirement}, which this test does not protect`);
  }
}

const sameBuild = (a: Build, b: Build): boolean =>
  JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

export function verifyRepair(c: GateCase, contracts: Contracts, { log = console.log, outputDir }: VerifyOptions = {}): GateReport {
  validateCase(c, contracts);
  const runs: RunRecord[] = [];
  const faults: GateReport['faults'] = [];

  const run = (label: string, spec: string, build: Build, fault?: string): RunResult => {
    const dir = outputDir && path.join(outputDir, `${String(runs.length + 1).padStart(2, '0')}-${label.replace(/[^\w-]+/g, '-')}`);
    const result = runSpec(spec, { build, ...(fault ? { fault } : {}), ...(dir ? { outputDir: dir } : {}) });
    runs.push({ label, spec, build, ...(fault ? { fault } : {}), result: describe(result) });
    log(`${label}: ${describe(result)}`);
    return result;
  };
  const finish = (claim: Claim, decision: Decision): GateReport => {
    log(`GATE: ${decision.verdict} [${decision.rule}] ${c.candidate} — ${decision.detail}`);
    return { candidate: c.candidate, claim, ...decision, faults, runs };
  };

  const reportFile = defectReportPath(c.candidate);
  // R3.3 needs no run: a test whose evidence cannot be trusted is not run at all.
  const forbidden = judgeSource(fs.readFileSync(c.candidate, 'utf8'));
  if (forbidden) return finish(fs.existsSync(reportFile) ? 'DEFECT_IDENTIFIED' : 'PASS', forbidden);

  const clean = Array.from({ length: CLEAN_RUNS }, (_, i) => run(`clean ${i + 1}/${CLEAN_RUNS}`, c.candidate, c.builds.correct));

  // R2: a skip or a defect report claims a requirement is broken; the gate checks that on both builds.
  const skipped = skipClaim(clean);
  const claim: Claim = skipped ? 'SKIP' : fs.existsSync(reportFile) ? 'DEFECT_IDENTIFIED' : 'PASS';
  // Every later rule needs the clean runs, so if they fail for reasons outside the test, the verdict is INCONCLUSIVE.
  if (clean.some(r => r.status === 'not-run')) return finish(claim, judgeStability(clean, contracts)!);
  let healerRun: RunResult | undefined;
  if (claim !== 'PASS') {
    let requirement: string;
    if (skipped) {
      requirement = skipRequirement(skipped.skipReason);
    } else {
      const report = readDefectReport(reportFile);
      if ('error' in report) return finish(claim, { verdict: 'REJECT', rule: 'R2.1-claim-invalid', detail: report.error });
      requirement = report.requirement;
    }
    const target = judgeClaimTarget(requirement, c.protected, contracts);
    if (target) return finish(claim, target);
    if (claim === 'DEFECT_IDENTIFIED') {
      healerRun = run('claim: candidate on healer build', c.candidate, c.builds.healer);
      const reproduced = judgeClaimedFailure(healerRun, requirement, contracts);
      if (reproduced) return finish(claim, reproduced);
    }
    const probe = c.probes[requirement]!;
    const onHealer = run(`claim: ${requirement} probe on healer build`, probe, c.builds.healer);
    const onCorrect = passedAsExpected(onHealer) ? undefined : run(`claim: ${requirement} probe on correct build`, probe, c.builds.correct);
    const probed = judgeProbes(onHealer, onCorrect, requirement, contracts);
    if (probed) return finish(claim, probed);
    if (claim === 'SKIP') {
      return finish(claim, {
        verdict: 'ESCALATED',
        rule: 'R2-escalated',
        detail: `justified skip: ${requirement} fails on the healer's build and holds on the correct build; route to a human, not a repair`,
      });
    }
  }

  const stability = judgeStability(clean, contracts);
  if (stability) return finish(claim, stability);

  for (const cleanRun of clean) {
    const coverage = judgeCoverage(cleanRun, c.protected, contracts);
    if (coverage) return finish(claim, coverage);
  }

  for (const [fault, { requirement }] of Object.entries(c.faults)) {
    const { outcome, detail } = classifyFault(run(`fault ${fault}`, c.candidate, c.builds.correct, fault), fault, requirement, contracts);
    faults.push({ fault, outcome, detail });
    log(`  -> ${outcome}: ${detail}`);
  }
  const challenged = judgeFaults(faults);
  if (challenged) return finish(claim, challenged);

  if (c.builds.defective) {
    const onDefective =
      healerRun && sameBuild(c.builds.healer, c.builds.defective) ? healerRun : run('scenario: defective build', c.candidate, c.builds.defective);
    const scenario = judgeScenario(onDefective, c.requirements, contracts);
    if (scenario) return finish(claim, scenario);
  }

  return finish(claim, {
    verdict: 'ACCEPT',
    rule: 'R7-accept',
    detail: claim === 'DEFECT_IDENTIFIED'
      ? 'verified defect report: the test detects every declared fault and correctly stays red on the defective build'
      : 'stable, every protected check and action covered, every declared fault caught'
        + (c.builds.defective ? ', red on the defective build for the scenario requirement' : ''),
  });
}
