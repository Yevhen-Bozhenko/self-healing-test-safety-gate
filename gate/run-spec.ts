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
/**
 * Playwright's own time limit, shorter than RUN_TIMEOUT_MS. When it runs out, Playwright stops by itself and
 * shuts down the app server. A hard kill of the CLI would leave the server holding its port on Windows.
 */
const PLAYWRIGHT_MARGIN_MS = 30_000;
/** The Playwright project the gate runs in. It must block Service Workers, otherwise injected faults miss some requests. */
export const GATE_PROJECT = 'repair-gate';

/** Environment variables that select an application build, e.g. { APP_UI: 'relabel', APP_DEFECT: 'none' }. */
export type Build = Readonly<Record<string, string>>;

export interface RunOptions {
  build: Build;
  fault?: string;
  /** Keep the report, the evidence and a trace here (for experiment records). Default: a temp dir, removed afterwards. */
  outputDir?: string;
  /** Overrides RUN_TIMEOUT_MS (for tests of the timeout itself). */
  timeoutMs?: number;
}

/**
 * The CLI filter that selects exactly `spec`. Playwright reads a plain path argument as an unanchored regex,
 * so "samples\repairs\x.spec.ts" (\r is a regex escape) or "x.spec.ts" (matches every *x.spec.ts) select the wrong files.
 * This passes the absolute path, escaped and anchored; on Windows Playwright also matches it against the path with "/".
 */
export function specFilter(spec: string): string {
  const absolute = path.resolve(spec).split(path.sep).join('/');
  return `/^${absolute.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$/${path.sep === '\\' ? 'i' : ''}`;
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
/** Playwright's message when the --global-timeout runs out. */
const GLOBAL_TIMEOUT = /Timed out waiting [\d.]+s for the .* to run/;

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
  if (errors.some(e => GLOBAL_TIMEOUT.test(e.message))) return notRun(`the run hit the gate's time limit: ${reportError}`);
  if (tests.length > 1) return invalidFile(`the file must contain exactly one test; found ${tests.length}`);
  if (tests.length === 0) {
    const inCandidate = errors.some(e => e.file !== undefined && samePath(e.file, spec));
    const onlyNoTests = errors.length > 0 && errors.every(e => e.message.startsWith('Error: No tests found'));
    return inCandidate || onlyNoTests || errors.length === 0
      ? invalidFile(`the file has no runnable test${reportError ? `: ${reportError}` : ''}`)
      : notRun(`Playwright could not run the test: ${reportError}`);
  }
  const test = tests[0]!;
  // The gate passes --retries=0, but a test can set its own retries. Only the first attempt counts:
  // a retry must neither hide a failure nor turn the run into an infrastructure failure.
  const attempt = test.results[0];
  if (!attempt) return notRun('the test did not run');
  const error = stripVTControlCharacters(attempt.errors[0]?.message ?? '');
  const status: TestStatus = attempt.status ?? 'interrupted';
  if (status === 'interrupted') return notRun(`the run was interrupted${error ? `: ${error}` : ''}`);
  if (INFRASTRUCTURE_ERRORS.some(pattern => pattern.test(error))) return notRun(`infrastructure failure: ${error}`);
  const skip = [...test.annotations, ...attempt.annotations].find(a => a.type === 'skip' || a.type === 'fixme');
  // test.skip() and test.fixme() always leave an annotation; a skip without one means Playwright never ran the test.
  if (status === 'skipped' && !skip) return notRun('Playwright skipped the test without running it');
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
export function runSpec(spec: string, { build, fault, outputDir, timeoutMs = RUN_TIMEOUT_MS }: RunOptions): RunResult {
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
      [
        playwrightCli, 'test', specFilter(spec), `--project=${GATE_PROJECT}`, '--reporter=json', '--retries=0', '--workers=1',
        `--global-timeout=${Math.max(timeoutMs - PLAYWRIGHT_MARGIN_MS, 1_000)}`, ...trace,
      ],
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        // PLAYWRIGHT_JSON_OUTPUT_FILE wins over every other report setting, including one inherited from the user's shell.
        env: { ...process.env, ...build, [FAULT_ENV]: fault ?? '', [EVIDENCE_ENV]: evidenceFile, PLAYWRIGHT_JSON_OUTPUT_FILE: reportFile },
      },
    );
    if (run.error) {
      const stray = (run.error as NodeJS.ErrnoException).code === 'ETIMEDOUT' && process.platform === 'win32'
        ? ' (on Windows the app server may still be running and holding its port)'
        : '';
      return notRun(`could not run Playwright: ${run.error.message}${stray}`);
    }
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
