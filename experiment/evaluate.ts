/**
 * Runs in the gate's pristine copy, started by runner.ts. Never in a healer's workspace.
 *
 *   attempt <scenario> <candidate> <outDir>   judge one candidate: plain runs, gate, hold-out, every fault
 *   baseline <outDir>                         what each starting test catches on the original build
 */
import fs from 'node:fs';
import path from 'node:path';
import { classifyFault, passedAsExpected, requirementsOf } from '../gate/classify.js';
import { runSpec, type Build } from '../gate/run-spec.js';
import { verifyRepair } from '../gate/verify.js';
import { faults as declaredFaults } from '../oracle/faults.js';
import { contracts } from '../oracle/requirements.js';
import { gateCase, isScenarioId, scenarios, startingTests, type ScenarioId } from '../oracle/scenarios.js';
import {
  ciDecision, ORIGINAL_BUILD, playwrightOutcome, sameBuild, type Baseline, type Evaluation, type FaultResult, type GateSummary, type PacketRun,
} from './records.js';

const write = (file: string, value: unknown): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
};

/** A plain run for the adjudicator: trace and app records, but not the oracle's evidence. */
function packetRun(name: PacketRun['name'], candidate: string, build: Build, out: string): PacketRun {
  const dir = path.join(out, 'packet', name);
  const result = runSpec(candidate, { build: { ...build, APP_DATA_DIR: path.join(dir, 'app-data') }, outputDir: path.join(dir, 'run') });
  fs.rmSync(path.join(dir, 'run', 'evidence.jsonl'), { force: true });
  return { name, build, status: result.status, expectedStatus: result.expectedStatus, error: result.error.split('\n')[0] ?? '', outcome: playwrightOutcome(result) };
}

function runGate(scenario: ScenarioId, candidate: string, holdout: boolean, out: string): { summary: GateSummary; faults: FaultResult[] } {
  const dir = path.join(out, holdout ? 'gate-holdout' : 'gate');
  const lines: string[] = [];
  const started = Date.now();
  const c = gateCase(scenario, candidate, { holdout });
  const report = verifyRepair(c, contracts, { log: line => lines.push(line), outputDir: path.join(dir, 'runs') });
  write(path.join(dir, 'report.json'), report);
  fs.writeFileSync(path.join(dir, 'log.txt'), lines.join('\n') + '\n');
  return {
    summary: { verdict: report.verdict, rule: report.rule, detail: report.detail, claim: report.claim, seconds: Math.round((Date.now() - started) / 1000), runs: report.runs.length },
    faults: report.faults.map(f => ({ ...f, requirement: c.faults[f.fault]?.requirement ?? '' })),
  };
}

/** Every declared fault. Reuses the gate's fault runs and runs the ones the gate skipped. */
function allFaults(scenario: ScenarioId, candidate: string, fromGate: readonly FaultResult[], out: string): FaultResult[] {
  const c = gateCase(scenario, candidate);
  return Object.entries(c.faults).map(([fault, { requirement }]) => {
    const known = fromGate.find(f => f.fault === fault);
    if (known) return known;
    const run = runSpec(candidate, { build: c.builds.correct, fault, outputDir: path.join(out, 'faults', fault) });
    return { fault, requirement, ...classifyFault(run, fault, requirement, contracts) };
  });
}

/** Progress lines, so a killed evaluation shows how far it got. */
const step = (what: string) => console.log(`${new Date().toISOString()} ${what}`);

function evaluateAttempt(scenario: ScenarioId, candidate: string, out: string): Evaluation {
  const { builds } = gateCase(scenario, candidate);
  step(`${scenario}: plain run on the healer build`);
  const healer = packetRun('healer-build', candidate, builds.healer, out);
  step(`healer build: ${healer.outcome}`);
  const correct = sameBuild(builds.correct, builds.healer) ? healer : packetRun('correct-build', candidate, builds.correct, out);
  step('gate');
  const gate = runGate(scenario, candidate, false, out);
  step(`gate: ${gate.summary.verdict} ${gate.summary.rule}`);
  const gateHoldout = scenarios[scenario].category === 'benign' ? null : runGate(scenario, candidate, true, out).summary;
  step('declared faults');
  return {
    outcomes: {
      healerBuild: healer.outcome,
      correctBuild: correct.outcome,
      // In D and M scenarios the healer's build is the defective one.
      defectiveBuild: builds.defective ? healer.outcome : null,
    },
    noGate: ciDecision(healer.outcome),
    packet: correct === healer ? [healer] : [healer, correct],
    gate: gate.summary,
    gateHoldout,
    faultBuild: builds.correct,
    faults: allFaults(scenario, candidate, gate.faults, out),
  };
}

function evaluateBaseline(out: string): Baseline {
  const tests: Baseline['tests'] = {};
  for (const [test, list] of Object.entries(startingTests)) {
    const tested = requirementsOf(list, contracts);
    const clean = runSpec(test, { build: ORIGINAL_BUILD });
    const faults: Record<string, FaultResult['outcome']> = {};
    for (const [fault, { requirement }] of Object.entries(declaredFaults)) {
      if (!tested.includes(requirement)) continue;
      faults[fault] = classifyFault(runSpec(test, { build: ORIGINAL_BUILD, fault }), fault, requirement, contracts).outcome;
    }
    tests[test] = { clean: passedAsExpected(clean) ? 'passed' : `${clean.status}: ${clean.error.split('\n')[0] ?? ''}`, faults };
    console.log(`baseline ${test}: ${JSON.stringify(tests[test])}`);
  }
  write(path.join(out, 'baseline.json'), { tests });
  return { tests };
}

const [mode, ...args] = process.argv.slice(2);
if (mode === 'attempt') {
  const [scenario = '', candidate = '', out = ''] = args;
  if (!isScenarioId(scenario) || !candidate || !out) throw new Error('usage: evaluate.ts attempt <scenario> <candidate> <outDir>');
  const evaluation = evaluateAttempt(scenario, candidate, out);
  write(path.join(out, 'evaluation.json'), evaluation);
  console.log(`healer build: ${evaluation.outcomes.healerBuild}, no gate: ${evaluation.noGate}; gate: ${evaluation.gate.verdict} ${evaluation.gate.rule}`);
} else if (mode === 'baseline' && args[0]) {
  evaluateBaseline(args[0]);
} else {
  throw new Error('usage: evaluate.ts attempt <scenario> <candidate> <outDir> | baseline <outDir>');
}
