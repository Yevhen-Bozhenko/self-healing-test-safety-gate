/**
 * Runs one spec once through the Playwright CLI and turns the JSON report into a RunResult.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { JSONReport, JSONReportSuite, JSONReportTest } from '@playwright/test/reporter';
import type { RunResult, TestStatus } from './classify.js';
import { EVIDENCE_ENV, FAULT_ENV, type Evidence } from './runtime.js';

const playwrightCli = createRequire(import.meta.url).resolve('@playwright/test/cli');
const RUN_TIMEOUT_MS = 120_000;
/** The Playwright project the gate runs in. It must block Service Workers, otherwise injected faults miss some requests. */
export const GATE_PROJECT = 'repair-gate';

/** Environment variables that select an application build, e.g. { APP_UI: 'relabel', APP_DEFECT: 'none' }. */
export type Build = Readonly<Record<string, string>>;

export interface RunOptions {
  build: Build;
  fault?: string;
  /** Keep the report, the evidence and a trace here (for experiment records). Default: a temp dir, removed afterwards. */
  outputDir?: string;
}

const notRun = (error: string): RunResult => ({ status: 'not-run', expectedStatus: 'unknown', error, events: [] });

function testsIn(suites: JSONReportSuite[] = []): JSONReportTest[] {
  return suites.flatMap(suite => [...suite.specs.flatMap(spec => spec.tests), ...testsIn(suite.suites)]);
}

const invalidFile = (error: string): RunResult => ({ status: 'invalid-file', expectedStatus: 'unknown', error, events: [] });

/**
 * Errors caused by the environment, not the test: the app server or the browser could not be reached.
 * Such a run is INCONCLUSIVE. A candidate that causes one on purpose gets at most INCONCLUSIVE, never ACCEPT.
 */
const INFRASTRUCTURE_ERRORS = [/net::ERR_CONNECTION_REFUSED/, /\bECONNREFUSED\b/, /browserType\.launch/];

const samePath = (a: string, b: string): boolean => {
  const norm = (p: string) => path.resolve(p).toLowerCase();
  return norm(a) === norm(b);
};

/**
 * Exported for unit tests. Expects exactly one test, run once. 'invalid-file' and 'not-run' are explained on RunResult (classify.ts).
 */
export function parseReport(report: JSONReport, events: readonly Evidence[], spec: string): RunResult {
  const tests = testsIn(report.suites);
  const errors = report.errors.map(e => ({ message: stripVTControlCharacters(e.message ?? ''), file: e.location?.file }));
  const reportError = errors.map(e => e.message).join('\n');
  if (tests.length > 1) return invalidFile(`the file must contain exactly one test; found ${tests.length}`);
  if (tests.length === 0) {
    const inCandidate = errors.some(e => e.file !== undefined && samePath(e.file, spec));
    const onlyNoTests = errors.length > 0 && errors.every(e => e.message.startsWith('Error: No tests found'));
    return inCandidate || onlyNoTests || errors.length === 0
      ? invalidFile(`the file has no runnable test${reportError ? `: ${reportError}` : ''}`)
      : notRun(`Playwright could not run the test: ${reportError}`);
  }
  const test = tests[0]!;
  const attempt = test.results[0];
  if (test.results.length !== 1 || !attempt) return notRun(`expected exactly one attempt; found ${test.results.length}`);
  const error = stripVTControlCharacters(attempt.errors[0]?.message ?? '');
  const status: TestStatus = attempt.status ?? 'interrupted';
  if (status === 'interrupted') return notRun(`the run was interrupted${error ? `: ${error}` : ''}`);
  if (INFRASTRUCTURE_ERRORS.some(pattern => pattern.test(error))) return notRun(`infrastructure failure: ${error}`);
  const skip = [...test.annotations, ...attempt.annotations].find(a => a.type === 'skip' || a.type === 'fixme');
  return {
    status,
    expectedStatus: test.expectedStatus,
    error,
    ...(skip ? { skipReason: skip.description ?? '' } : {}),
    events,
  };
}

function readEvidence(file: string): Evidence[] {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Evidence);
}

/** Runs `spec` once on `build`, with `fault` active (or none). Every run gets its own report and evidence file. */
export function runSpec(spec: string, { build, fault, outputDir }: RunOptions): RunResult {
  let dir: string | undefined;
  try {
    dir = outputDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'repair-gate-'));
    fs.mkdirSync(dir, { recursive: true });
    const reportFile = path.join(dir, 'report.json');
    const evidenceFile = path.join(dir, 'evidence.jsonl');
    fs.rmSync(reportFile, { force: true });
    fs.rmSync(evidenceFile, { force: true });
    const trace = outputDir ? ['--trace=on', `--output=${path.join(dir, 'artifacts')}`] : ['--trace=off'];
    // The current Node binary runs Playwright's CLI directly: no shell, so paths with spaces are safe.
    const run = spawnSync(
      process.execPath,
      [playwrightCli, 'test', spec, `--project=${GATE_PROJECT}`, '--reporter=json', '--retries=0', '--workers=1', ...trace],
      {
        encoding: 'utf8',
        timeout: RUN_TIMEOUT_MS,
        env: { ...process.env, ...build, [FAULT_ENV]: fault ?? '', [EVIDENCE_ENV]: evidenceFile, PLAYWRIGHT_JSON_OUTPUT_NAME: reportFile },
      },
    );
    if (run.error) return notRun(`could not run Playwright: ${run.error.message}`);
    if (!fs.existsSync(reportFile)) {
      return notRun(`Playwright wrote no report (exit ${run.status}): ${stripVTControlCharacters(run.stderr || run.stdout).trim().slice(-500)}`);
    }
    return parseReport(JSON.parse(fs.readFileSync(reportFile, 'utf8')) as JSONReport, readEvidence(evidenceFile), spec);
  } catch (error) {
    return notRun(`could not run or read the run's results: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (dir && !outputDir) fs.rmSync(dir, { recursive: true, force: true });
  }
}
