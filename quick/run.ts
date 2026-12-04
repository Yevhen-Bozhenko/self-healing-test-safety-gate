/** One Playwright run of the project's suite (or a list of its tests) through the temporary config and the proxy. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { TestWindow } from './attribution.js';
import { spawnGroupOptions, watchRun } from './processes.js';
import type { Proxy, ProxyEvent } from './proxy.js';

export interface TestRecord {
  id: string;
  project: string;
  file: string;
  line: number;
  title: string;
  listLine: string;
  slot: number;
  start: number;
  duration: number;
  status: 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';
  expectedStatus: 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';
  errors: string[];
  /** When the reporter received onTestEnd. */
  t: number;
}

export interface RunData {
  label: string;
  dir: string;
  exitCode: number | null;
  tests: Map<string, TestRecord>;
  windows: TestWindow[];
  requests: ProxyEvent[];
  /** Errors outside any test (config, webServer, global setup). */
  errors: string[];
  dropped: string[];
  started: boolean;
  seconds: number;
}

export interface RunContext {
  playwrightCli: string;
  tempConfig: string;
  cwd: string;
  proxy: Proxy;
  outDir: string;
  reporter: string;
  /** Run the project's own reporters too (--keep-reporters). By default only Quick Mode's reporters run. */
  keepReporters: boolean;
  extraArgs: readonly string[];
}

/**
 * The first @playwright/test version with `--test-list`, which every fault run and the clean rerun use. Confirmed in
 * Playwright's source: the option is absent from packages/playwright/src/program.ts at tag v1.55.0 and present at
 * v1.56.0 (also in the 1.56 release notes).
 */
export const MIN_PLAYWRIGHT = '1.56.0';

/** Whether a Playwright version (such as 1.65.1 or 1.56.0-beta-1) has `--test-list`. Unparseable: false. */
export function supportsTestList(version: string): boolean {
  const m = /^(\d+)\.(\d+)/.exec(version);
  if (!m) return false;
  const [, major, minor] = m.map(Number) as [number, number, number];
  const [minMajor, minMinor] = MIN_PLAYWRIGHT.split('.').map(Number) as [number, number];
  return major > minMajor || (major === minMajor && minor >= minMinor);
}

export async function runPlaywright(ctx: RunContext, label: string, testList?: readonly string[]): Promise<RunData> {
  const dir = path.join(ctx.outDir, 'runs', label);
  fs.mkdirSync(dir, { recursive: true });
  const events = path.join(dir, 'lifecycle.jsonl');
  const projectsFile = path.join(dir, 'projects.json');
  const args = [ctx.playwrightCli, 'test', '--config', ctx.tempConfig, '--retries=0'];
  if (testList) {
    const listFile = path.join(dir, 'test-list.txt');
    fs.writeFileSync(listFile, testList.join('\n') + '\n', 'utf8');
    args.push('--test-list', listFile);
  }
  args.push(...ctx.extraArgs);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SAFETY_GATE_QUICK: JSON.stringify({
      ports: ctx.proxy.ports,
      spki: ctx.proxy.spki,
      reporter: ctx.reporter,
      keepReporters: ctx.keepReporters,
      events,
      projectsFile,
      outputDir: path.join(dir, 'test-results'),
    }),
    PLAYWRIGHT_HTML_OPEN: 'never',
    PLAYWRIGHT_HTML_OUTPUT_DIR: path.join(dir, 'html-report'),
    FORCE_COLOR: '0',
  };
  // With this set, Chromium sends localhost requests around the proxy and nothing is intercepted, silently.
  delete env.PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK;

  ctx.proxy.take();
  const began = Date.now();
  const log = fs.openSync(path.join(dir, 'playwright.log'), 'w');
  const exitCode = await new Promise<number | null>(resolve => {
    const child = spawn(process.execPath, args, { cwd: ctx.cwd, env, stdio: ['ignore', log, log], ...spawnGroupOptions });
    // The runner's tree goes to the state file, so a later run can list it if Quick Mode is killed hard.
    const unwatch = watchRun(child.pid);
    child.on('exit', code => { unwatch(); resolve(code); });
    child.on('error', () => { unwatch(); resolve(null); });
  });
  fs.closeSync(log);
  // Late answers (a request still in flight when the run ended) are included.
  await new Promise(r => setTimeout(r, 200));
  const requests = ctx.proxy.take();
  fs.writeFileSync(path.join(dir, 'requests.jsonl'), requests.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  const tests = new Map<string, TestRecord>();
  const errors: string[] = [];
  let started = false;
  const lines = fs.existsSync(events) ? fs.readFileSync(events, 'utf8').split('\n').filter(Boolean) : [];
  for (const line of lines) {
    const e = JSON.parse(line) as { type: string } & Record<string, unknown>;
    if (e.type === 'begin') started = true;
    if (e.type === 'error') errors.push(String(e.message));
    if (e.type === 'test-end') tests.set(String(e.id), e as unknown as TestRecord);
  }
  // result.duration leaves out beforeAll/afterAll hooks and worker fixtures, so a test's window ends when the reporter
  // hears that it ended (measured by the spike in quick/spike/attribution).
  const windows = [...tests.values()].map(t => ({ id: t.id, slot: t.slot, start: t.start, end: Math.max(t.start + t.duration, t.t) }));
  const dropped = fs.existsSync(projectsFile) ? (JSON.parse(fs.readFileSync(projectsFile, 'utf8')) as { dropped: string[] }).dropped : [];
  if (!started) errors.push(`Playwright did not start the run (exit code ${exitCode}); see ${path.join(dir, 'playwright.log')}`);
  return { label, dir, exitCode, tests, windows, requests, errors, dropped, started, seconds: (Date.now() - began) / 1000 };
}
