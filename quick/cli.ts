/**
 * Safety Gate Quick Mode (preview): runs a project's existing Playwright suite through a proxy, changes one JSON API
 * endpoint's answers at a time, and reports which tests notice.
 *
 *   safety-gate quick [--config <file>] [--max-runs <n>] [--out <dir>] [-- <playwright test args>]
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { attributeRun, classify, endpointUsage, planRuns, unstableTests, type Result } from './analysis.js';
import { DEFAULT_ATTRIBUTION, type AttributionOptions, type Strategy } from './attribution.js';
import { beginState, findLeftovers, stopAll, stopCommands } from './processes.js';
import { startProxy, type Proxy, type ProxyEvent } from './proxy.js';
import { byOutcome, findingLine, progressLine, terminalSummary, titleOf, toMarkdown, UNSUPPORTED, type QuickReport } from './report.js';
import { MIN_PLAYWRIGHT, runPlaywright, supportsTestList, type RunContext, type RunData } from './run.js';
import { findConfig, removeStale, removeTempConfig, writeTempConfig } from './temp-config.js';

const HELP = `Safety Gate Quick Mode (preview)

Usage: safety-gate quick [options] [-- <extra playwright test arguments>]

Runs your Playwright suite once as a baseline, then reruns the tests that use each JSON API endpoint with one
automatic fault in that endpoint's answers (a changed number, a dropped array item, HTTP 500), and reports which
tests notice. Your test files and config are not changed.

Options:
  --config <file>     Playwright config (default: playwright.config.{ts,js,mts,mjs,cts,cjs} in this folder)
  --max-runs <n>      Playwright runs at most, baseline and clean rerun included; 3 or more (default: 12)
  --out <dir>         Where the report, run logs and test artifacts go (default: ./safety-gate-quick)
  --keep-reporters    Also run the reporters from your config (by default only Quick Mode's run, so your report
                      files are not written; with this flag, files they write, such as JUnit, are overwritten)
  --baseline-only     Run the baseline and write the attribution data, without faults
  --attribution <s>   window | latest-started (default: ${DEFAULT_ATTRIBUTION.strategy})
  --margin <ms>       Requests this close to a test boundary stay unattributed (default: ${DEFAULT_ATTRIBUTION.marginMs})
  --verbose           While the runs go on, print every test's result, not only weakness candidates
  -h, --help          Show this help

After --, --reporter, --config/-c and --retries are refused: Quick Mode sets them itself.
`;

interface Options {
  config?: string;
  maxRuns: number;
  out: string;
  baselineOnly: boolean;
  keepReporters: boolean;
  verbose: boolean;
  attribution: AttributionOptions;
  extra: string[];
}

function parse(argv: string[]): Options {
  const opts: Options = { maxRuns: 12, out: 'safety-gate-quick', baselineOnly: false, keepReporters: false, verbose: false, attribution: { ...DEFAULT_ATTRIBUTION }, extra: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new UsageError(`${a} needs a value`);
      return v;
    };
    if (a === '--') { opts.extra = checkExtra(argv.slice(i + 1)); break; }
    else if (a === '--config' || a === '-c') opts.config = value();
    else if (a === '--max-runs') opts.maxRuns = Number(value());
    else if (a === '--out') opts.out = value();
    else if (a === '--baseline-only') opts.baselineOnly = true;
    else if (a === '--keep-reporters') opts.keepReporters = true;
    else if (a === '--verbose') opts.verbose = true;
    else if (a === '--attribution') opts.attribution.strategy = value() as Strategy;
    else if (a === '--margin') opts.attribution.marginMs = Number(value());
    else if (a === '-h' || a === '--help') { process.stdout.write(HELP); process.exit(0); }
    else throw new UsageError(`unknown option ${a}`);
  }
  if (!Number.isInteger(opts.maxRuns) || opts.maxRuns < 3) {
    throw new UsageError('--max-runs must be a whole number of at least 3: one run is the baseline, one is kept for the clean rerun of tests that failed under a fault, so 3 is the smallest budget with room for a fault run');
  }
  if (!Number.isFinite(opts.attribution.marginMs) || opts.attribution.marginMs < 0) throw new UsageError('--margin must be a number of milliseconds, 0 or more (for example --margin 10)');
  if (!['window', 'latest-started'].includes(opts.attribution.strategy)) throw new UsageError('--attribution must be window or latest-started');
  return opts;
}

/** Playwright options after `--` that would override what Quick Mode itself passes or configures. */
const RESERVED: { flags: string[]; why: string }[] = [
  { flags: ['--reporter'], why: "it replaces Quick Mode's own reporter, so no test result is recorded (use --keep-reporters to run your config's reporters too)" },
  { flags: ['--config', '-c'], why: "Quick Mode runs your config through its own temporary config, which adds the proxy (use Quick Mode's --config <file>, before --)" },
  { flags: ['--retries'], why: 'Quick Mode runs every test once per run (--retries=0); a retry would mix the results and requests of several attempts' },
];

function checkExtra(extra: string[]): string[] {
  for (const arg of extra) {
    const name = arg.split('=')[0]!;
    const hit = RESERVED.find(r => r.flags.includes(name));
    if (hit) throw new UsageError(`${name} cannot be passed to Playwright after --: ${hit.why}`);
  }
  return extra;
}

class UsageError extends Error {}

/** In the output folder: shows that Quick Mode created it, so its runs/ folder may be deleted. */
const OUT_MARKER = '.safety-gate-quick';

/**
 * Makes the output folder ready. Quick Mode deletes runs/ only in a folder it created (one with its marker file); a
 * folder that holds anything else without the marker is refused, so a user's own files are never deleted.
 */
function prepareOutDir(outDir: string): void {
  const marker = path.join(outDir, OUT_MARKER);
  if (fs.existsSync(outDir)) {
    if (!fs.statSync(outDir).isDirectory()) throw new UsageError(`--out ${outDir} is a file, not a folder`);
    if (fs.existsSync(marker)) {
      fs.rmSync(path.join(outDir, 'runs'), { recursive: true, force: true });
    } else if (fs.readdirSync(outDir).length) {
      throw new UsageError(`${outDir} already holds files that Quick Mode did not write (it has no ${OUT_MARKER} marker file). Quick Mode clears its runs/ folder in its output folder on every run, so it only uses a new or empty folder, or one it created. Pass --out with another folder, or delete this one if it is an output of an older Quick Mode version.`);
    }
  }
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(marker, 'This folder was created by Safety Gate Quick Mode. Each run deletes and rewrites its runs/ folder.\n');
}

const here = path.dirname(fileURLToPath(import.meta.url));
const say = (s: string) => process.stdout.write(s + '\n');
// If the output is piped into something that stops reading (| head), keep running: the report is still written.
process.stdout.on('error', () => undefined);

function playwrightCliFor(configDir: string): string {
  const require = createRequire(path.join(configDir, 'noop.js'));
  for (const id of ['@playwright/test/cli', 'playwright/cli']) {
    try {
      return require.resolve(id);
    } catch { /* try the next */ }
  }
  throw new UsageError(`@playwright/test is not installed for ${configDir}. Run npm install in your project first.`);
}

/** Stops before any run if the project's Playwright has no --test-list (cli.js sits next to its package.json). */
function checkPlaywrightVersion(playwrightCli: string): void {
  let version = 'unknown';
  try {
    version = String((JSON.parse(fs.readFileSync(path.join(path.dirname(playwrightCli), 'package.json'), 'utf8')) as { version?: unknown }).version);
  } catch { /* reported as unknown below */ }
  if (!supportsTestList(version)) {
    throw new UsageError(`Quick Mode needs @playwright/test ${MIN_PLAYWRIGHT} or newer (it reruns selected tests with --test-list, added in 1.56); this project has ${version} (${playwrightCli}). Update it with: npm install -D @playwright/test@latest`);
  }
}

let tempConfig: string | undefined;
let proxy: Proxy | undefined;
/** Stops the process tree this run started (Playwright, browsers, webServer) and removes the temp config. */
function cleanup(): void {
  stopAll();
  removeTempConfig(tempConfig);
  tempConfig = undefined;
}

export async function main(argv: string[]): Promise<number> {
  const began = Date.now();
  const opts = parse(argv);
  const cwd = process.cwd();
  const config = findConfig(cwd, opts.config);
  if (!config) throw new UsageError(opts.config ? `config not found: ${opts.config}` : `no playwright.config.* in ${cwd}; pass --config <file>`);
  const configDir = path.dirname(config);
  const playwrightCli = playwrightCliFor(configDir);
  checkPlaywrightVersion(playwrightCli);
  const warnings: string[] = [];
  for (const stale of removeStale(configDir)) say(`Removed a temporary config left by a Quick Mode run that was killed: ${stale}`);
  for (const left of findLeftovers()) {
    say(`A Quick Mode run that was killed (PID ${left.run}, started ${new Date(left.started).toLocaleString()}) left ${left.processes.length} process(es) running:`);
    for (const p of left.processes) say(`  PID ${String(p.pid).padEnd(7)} ${p.uncertain ? '(uncertain) ' : ''}${p.command.slice(0, 160)}`);
    const uncertain = left.processes.filter(p => p.uncertain).map(p => p.pid);
    if (uncertain.length) say(`  Uncertain: started after their parent was last seen alive, so they may belong to another program that reused its PID. Check them yourself; they are not in the command below.`);
    const commands = stopCommands(left.processes);
    say('  Quick Mode does not stop them, in case you still need them.' + (commands.length ? ' To stop them:' : ''));
    for (const c of commands) say(`    ${c}`);
    warnings.push(`${left.processes.length} process(es) left by a killed Quick Mode run (PID ${left.run}) may still be running: PIDs ${left.processes.map(p => p.pid).join(', ')}.${uncertain.length ? ` Uncertain (check before stopping): ${uncertain.join(', ')}.` : ''}${commands.length ? ` Stop the others with: ${commands.join('; ')}` : ''}`);
  }

  const outDir = path.resolve(cwd, opts.out);
  prepareOutDir(outDir);

  const slots = Math.max(16, os.availableParallelism());
  proxy = await startProxy(slots);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) {
    process.on(signal, () => {
      say(`\nSafety Gate Quick Mode: ${signal} received, cleaning up.`);
      cleanup();
      // 128 + signal number: 143 for SIGTERM, as a shell reports a process it terminated; 130 otherwise (Ctrl+C).
      process.exit(signal === 'SIGTERM' ? 143 : 130);
    });
  }
  process.on('exit', cleanup);
  tempConfig = writeTempConfig(config);
  beginState();
  const ctx: RunContext = { playwrightCli, tempConfig, cwd, proxy, outDir, reporter: path.join(here, 'reporter.mjs'), keepReporters: opts.keepReporters, extraArgs: opts.extra };
  if (process.env.PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK) warnings.push('PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK was set; Quick Mode unset it for its runs so localhost requests reach the proxy.');

  say(`Safety Gate Quick Mode (preview): ${path.relative(cwd, config) || config}`);
  say('Baseline run (no faults)...');
  const baseline = await runPlaywright(ctx, 'baseline');
  if (!baseline.started || baseline.tests.size === 0) {
    say(`The baseline run did not produce test results:\n  ${baseline.errors.join('\n  ') || `see ${baseline.dir}`}`);
    return 2;
  }
  if (baseline.dropped.length) {
    say(`  NOTICE: Quick Mode is Chromium only. Not run, and not in the report's results: project(s) ${baseline.dropped.join(', ')}.`);
  }
  const baselineAttr = attributeRun(baseline, opts.attribution);
  const usage = endpointUsage(baselineAttr);
  const tests = [...baseline.tests.values()];
  const passing = new Set(tests.filter(t => t.status === 'passed' && t.expectedStatus === 'passed').map(t => t.id));
  // test.fail(): failing is the expected baseline. Not in `passing`, so never rerun with a fault, and not a failure.
  const expectedFail = tests.filter(t => t.status !== 'skipped' && t.expectedStatus !== 'passed' && t.status === t.expectedStatus);
  const failed = tests.filter(t => t.status !== 'skipped' && !passing.has(t.id) && !expectedFail.includes(t));
  // Only tests that are scored: a skipped, failed or test.fail() test is never classified, so it needs no warning.
  const silent = new Set(tests.filter(t => passing.has(t.id) && !baselineAttr.byTest.has(t.id)).map(t => t.id));
  const jsonRequests = baseline.requests.filter(r => r.json).length;
  say(`  ${passing.size}/${tests.length} passed in ${baseline.seconds.toFixed(1)} s; ${baseline.requests.length} requests intercepted, ${jsonRequests} JSON API answers on ${usage.size} endpoints.`);
  if (baseline.requests.length === 0) {
    warnings.push('NO REQUESTS WERE INTERCEPTED. The browser did not use the proxy, so no fault can be delivered and every result is INCONCLUSIVE. Check that the tests use Chromium launched by Playwright (not connectOptions/CDP) and that no proxy is configured elsewhere.');
  } else if (jsonRequests === 0) {
    warnings.push('No JSON API answers were intercepted (only pages and assets). Quick Mode changes JSON answers only, so there is nothing to change. If your tests mock the API with page.route(), those answers never reach the proxy.');
  }
  const proxyErrors = baseline.requests.filter(r => r.error);
  if (proxyErrors.length) {
    warnings.push(`${proxyErrors.length} request(s) failed inside the Quick Mode proxy in the baseline (first: ${proxyErrors[0]!.method} ${proxyErrors[0]!.url}: ${proxyErrors[0]!.error}). Baseline failures may come from Quick Mode, not from your app.`);
  }
  if (failed.length) warnings.push(`${failed.length} test(s) failed the baseline run through Quick Mode; they are not judged. If they pass in a normal run, tell us: the proxy may be the cause.`);
  if (silent.size) warnings.push(`${silent.size} test(s) had no request attributed to them in the baseline; they are INCONCLUSIVE rather than NOT_EXERCISED.`);

  // Built once, so writing the file stays linear in the number of requests.
  const ownerOf = new Map<ProxyEvent, string>();
  for (const [test, events] of baselineAttr.byTest) for (const e of events) ownerOf.set(e, test);
  const unattributedOf = new Map(baselineAttr.unattributed.map(u => [u.event, u]));
  const windowOf = new Map(baseline.windows.map(w => [w.id, w]));
  fs.writeFileSync(path.join(outDir, 'attribution.json'), JSON.stringify({
    options: opts.attribution,
    windows: baseline.windows,
    // start and end are the window used for attribution (end: when the reporter heard the test end, if later).
    tests: tests.map(t => ({ id: t.id, title: titleOf(t, t.id), slot: t.slot, start: windowOf.get(t.id)?.start ?? t.start, end: windowOf.get(t.id)?.end ?? t.start + t.duration, status: t.status })),
    requests: baseline.requests.map(r => {
      const un = unattributedOf.get(r);
      return { ...r, attributedTo: ownerOf.get(r) ?? null, unattributed: un ? { reason: un.reason, near: un.near } : undefined };
    }),
  }, null, 2));
  if (opts.baselineOnly) {
    say(`Baseline only: attribution data written to ${path.join(outDir, 'attribution.json')}`);
    return 0;
  }

  const plan = planRuns(usage, passing, proxy.samples, opts.maxRuns - 2);
  say(`Fault runs planned: ${plan.runs.length} (${plan.skipped.filter(s => s.reason === 'over --max-runs').length} over --max-runs), smallest first.`);
  // Which runs fit the budget is planRuns' choice; only the order changes: the runs that rerun fewest tests go first,
  // so the first findings come sooner. The sort is stable, so equal sizes keep planRuns' order.
  const order = [...plan.runs].sort((a, b) => a.tests.length - b.tests.length);
  const faultRuns: { planned: (typeof plan.runs)[number]; data: RunData }[] = [];
  const runsSummary: QuickReport['runs'] = [{ label: 'baseline', tests: baseline.tests.size, delivered: 0, seconds: baseline.seconds }];
  let n = 0;
  let firstFinding: number | null = null;
  const provisional = new Map<string, string>();
  const key = (r: { test: string; endpoint: string; fault: string }) => `${r.test}|${r.endpoint}|${r.fault}`;
  for (const planned of order) {
    n++;
    proxy.setFault({ endpoint: planned.endpoint, fault: planned.fault });
    const list = planned.tests.map(id => baseline.tests.get(id)!.listLine);
    const data = await runPlaywright(ctx, `fault-${String(n).padStart(2, '0')}`, list);
    proxy.setFault(undefined);
    const delivered = data.requests.filter(r => r.delivered).length;
    if (delivered === 0) warnings.push(`Fault ${planned.fault} on ${planned.endpoint} was never delivered (no answer was changed in its run).`);
    if (data.errors.length) warnings.push(`Run ${data.label}: ${data.errors[0]}`);
    // Print this run's findings now. A failure is printed as "to confirm": its clean rerun comes after the last run.
    const attributed = attributeRun(data, opts.attribution);
    const now = byOutcome(planned.tests.filter(t => passing.has(t)).map(test => ({ ...classify(test, planned, data, attributed, new Map(), silent), title: titleOf(baseline.tests.get(test), test) })));
    say(progressLine(n, order.length, planned, now, data.seconds));
    if (opts.verbose) say(`    ${planned.tests.length} test(s) rerun, ${delivered} answer(s) changed, ${data.seconds.toFixed(1)} s`);
    for (const r of now) {
      provisional.set(key(r), r.outcome);
      if (opts.verbose || r.outcome === 'WEAKNESS_CANDIDATE') say(findingLine(r, r.outcome === 'DETECTED'));
      if (firstFinding === null && (r.outcome === 'DETECTED' || r.outcome === 'WEAKNESS_CANDIDATE')) firstFinding = (Date.now() - began) / 1000;
    }
    faultRuns.push({ planned, data });
    runsSummary.push({ label: data.label, endpoint: planned.endpoint, fault: planned.fault, tests: data.tests.size, delivered, seconds: data.seconds });
  }

  // Confirm: every test that passed the baseline but not a fault run gets one more clean run.
  const changed = [...new Set(faultRuns.flatMap(({ data }) => [...data.tests.values()]
    .filter(t => passing.has(t.id) && !(t.status === 'passed' && t.expectedStatus === 'passed')).map(t => t.id)))];
  let confirm: RunData | undefined;
  if (changed.length) {
    say(`Clean rerun of ${changed.length} test(s) whose outcome changed under a fault...`);
    confirm = await runPlaywright(ctx, 'confirm', changed.map(id => baseline.tests.get(id)!.listLine));
    runsSummary.push({ label: 'confirm', tests: confirm.tests.size, delivered: 0, seconds: confirm.seconds });
  }
  const unstable = unstableTests(baseline, confirm, changed);

  const results: QuickReport['results'] = [];
  for (const { planned, data } of faultRuns) {
    const attributed = attributeRun(data, opts.attribution);
    for (const test of passing) {
      const r: Result = classify(test, planned, data, attributed, unstable, silent);
      results.push({ ...r, title: titleOf(baseline.tests.get(test), test) });
    }
  }
  const changedByConfirm = results.filter(r => provisional.get(key(r)) === 'DETECTED' && r.outcome !== 'DETECTED');
  const totalDelivered = runsSummary.reduce((s, r) => s + r.delivered, 0);
  if (faultRuns.length && totalDelivered === 0) warnings.unshift('NO FAULT WAS DELIVERED in any fault run. No result below shows detection or weakness.');
  if (faultRuns.length === 0 && baseline.requests.length) warnings.push('No fault run was possible (see "Fault runs not done").');

  const report: QuickReport = {
    tool: 'safety-gate-quick-mode',
    preview: true,
    // Relative to the folder Quick Mode was run in: an absolute path can show the user's name (C:\Users\<name>\...).
    config: path.relative(cwd, config) || config,
    warnings,
    projectsNotRun: baseline.dropped,
    baseline: { tests: tests.length, passed: passing.size, failed: failed.map(t => `${titleOf(t, t.id)} (${t.status})`), expectedFailures: expectedFail.map(t => titleOf(t, t.id)), skipped: tests.filter(t => t.status === 'skipped').length, seconds: baseline.seconds },
    interception: {
      requests: baseline.requests.length,
      jsonRequests,
      attributed: [...baselineAttr.byTest.values()].reduce((s, e) => s + e.length, 0),
      unattributed: baselineAttr.unattributed.length,
      endpoints: usage.size,
    },
    runs: runsSummary,
    skippedRuns: plan.skipped,
    results,
    unsupported: [...UNSUPPORTED],
    firstFindingSeconds: firstFinding,
    totalSeconds: (Date.now() - began) / 1000,
  };
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
  const md = path.join(outDir, 'report.md');
  fs.writeFileSync(md, toMarkdown(report));
  say(terminalSummary(report, md, changedByConfirm));
  return 0;
}

export async function run(argv: string[]): Promise<void> {
  let code: number;
  try {
    code = await main(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`safety-gate quick: ${error.message}\n`);
      code = 2;
    } else {
      process.stderr.write(`safety-gate quick: ${error instanceof Error ? error.stack : String(error)}\n`);
      code = 1;
    }
  }
  cleanup();
  await proxy?.close();
  process.exit(code);
}
