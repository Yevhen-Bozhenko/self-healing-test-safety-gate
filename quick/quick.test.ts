import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attributeRun, classify, endpointUsage, planRuns, unstableTests, type PlannedRun, type Result } from './analysis.js';
import { attribute, type TestWindow } from './attribution.js';
import { describeItem, endpointOf, mutate, redactUrl } from './faults.js';
import { posixKillPlan, stopCommands, treeOf, type ProcessInfo } from './processes.js';
import type { ProxyEvent } from './proxy.js';
import { supportsTestList, type RunData, type TestRecord } from './run.js';
import { groupWeakness, progressLine, terminalSummary, toMarkdown, UNSUPPORTED, type QuickReport } from './report.js';
import { BROWSER_OF_SOURCE } from './temp-config.js';

// ---- faults ----

test('endpointOf replaces record ids and drops the query', () => {
  assert.equal(endpointOf('get', 'http://h:1/api/orders/order-17?x=1'), 'GET http://h:1/api/orders/:id');
  assert.equal(endpointOf('DELETE', 'http://h/todo/42'), 'DELETE http://h/todo/:id');
  assert.equal(endpointOf('GET', 'http://h/api/v2/items'), 'GET http://h/api/v2/items');
});

test('change-number doubles the first non-id number, breadth-first, and never changes ids', () => {
  const m = mutate('change-number', 200, { id: 7, lines: [{ quantity: 1 }], totalCents: 2600 });
  assert.deepEqual(m?.body, { id: 7, lines: [{ quantity: 1 }], totalCents: 5200 });
  assert.equal(mutate('change-number', 200, { id: 1, title: 'x' }), undefined);
  assert.deepEqual(mutate('change-number', 200, { n: 0 })?.body, { n: 1 });
});

test('drop-item describes the removed item by its field names only, never its contents', () => {
  const m = mutate('drop-item', 200, { customers: [{ id: 1, name: 'Ann Lee', email: 'ann@example.com' }, { id: 2, name: 'Bo Chen', email: 'bo@example.com' }] });
  assert.equal(m?.change, '$.customers lost its last item: an item with fields id, name, email');
  assert.doesNotMatch(m!.change, /Bo Chen|bo@example\.com|2/);
  // Keys that are not field names (here an email used as a key) are counted, not shown; values never appear.
  assert.equal(describeItem({ 'ann@example.com': 1, total: 5 }), 'an item with fields total and 1 more key(s)');
  assert.equal(describeItem('ann@example.com'), 'a string');
  assert.equal(describeItem(42), 'a number');
  assert.equal(describeItem([1, 2]), 'an array of 2 item(s)');
  assert.equal(describeItem(null), 'null');
  assert.equal(describeItem({}), 'an empty object');
  // A changed number keeps its values: they make the finding understandable.
  assert.equal(mutate('change-number', 200, { totalCents: 1800 })?.change, '$.totalCents 1800 → 3600');
});

test('redactUrl keeps query parameter names and replaces every value', () => {
  assert.equal(redactUrl('http://h:1/api/a?token=abc123&page=2'), 'http://h:1/api/a?token=…&page=…');
  assert.equal(redactUrl('https://h/cb?code=xyz&flag&email=a%40b.c#frag'), 'https://h/cb?code=…&flag&email=…');
  assert.equal(redactUrl('https://user:secret@h/p'), 'https://h/p');
  assert.equal(redactUrl('http://h/plain'), 'http://h/plain');
  assert.doesNotMatch(redactUrl('http://h/a?token=abc123&page=2'), /abc123|=2/);
});

test('drop-item removes the last item of the first non-empty array', () => {
  assert.deepEqual(mutate('drop-item', 200, { a: [], b: [1, 2] })?.body, { a: [], b: [1] });
  assert.deepEqual(mutate('drop-item', 200, [{ id: 1 }, { id: 2 }])?.body, [{ id: 1 }]);
  assert.equal(mutate('drop-item', 200, []), undefined);
});

test('http-500 replaces the status', () => {
  assert.equal(mutate('http-500', 200, {})?.status, 500);
  assert.equal(mutate('http-500', 500, {}), undefined);
});

// ---- attribution ----

const w = (id: string, slot: number, start: number, end: number): TestWindow => ({ id, slot, start, end });
const windows = [w('a', 0, 1000, 2000), w('b', 0, 2005, 3000), w('c', 1, 1000, 3000)];

test('a request inside one test in its slot belongs to that test', () => {
  assert.deepEqual(attribute(1500, 0, windows, { strategy: 'window', marginMs: 10 }), { test: 'a' });
  assert.deepEqual(attribute(1500, 1, windows, { strategy: 'window', marginMs: 10 }), { test: 'c' });
});

test('a request near a boundary is unattributed and names the tests it may belong to', () => {
  const a = attribute(2003, 0, windows, { strategy: 'latest-started', marginMs: 10 });
  assert.equal(a.test, undefined);
  assert.deepEqual(new Set(a.test === undefined ? a.near : []), new Set(['a', 'b']));
});

test('after the last test: window leaves it unattributed, latest-started gives it to that test', () => {
  assert.equal(attribute(3500, 0, windows, { strategy: 'window', marginMs: 10 }).test, undefined);
  assert.deepEqual(attribute(3500, 0, windows, { strategy: 'latest-started', marginMs: 10 }), { test: 'b' });
});

test('a slot with no test leaves the request unattributed', () => {
  assert.equal(attribute(1500, 5, windows, { strategy: 'latest-started', marginMs: 10 }).test, undefined);
});

// ---- outcomes ----

const E = 'GET http://h/api/items';
const ev = (t: number, extra: Partial<ProxyEvent> = {}): ProxyEvent => ({ t, slot: 0, method: 'GET', url: 'http://h/api/items', endpoint: E, json: true, status: 200, ...extra });
const rec = (id: string, status: TestRecord['status'], errors: string[] = []): TestRecord => ({
  id, project: 'p', file: 'f.spec.ts', line: 1, title: id, listLine: `[p] › f.spec.ts › ${id}`, slot: 0, start: 0, duration: 0,
  status, expectedStatus: 'passed', errors, t: 0,
});
const runOf = (tests: TestRecord[], wins: TestWindow[], requests: ProxyEvent[]): RunData => ({
  label: 'r', dir: '', exitCode: 0, tests: new Map(tests.map(t => [t.id, t])), windows: wins, requests, errors: [], dropped: [], started: true, seconds: 1,
});
const opts = { strategy: 'latest-started', marginMs: 10 } as const;
const planned: PlannedRun = { endpoint: E, fault: 'change-number', tests: ['a'] };
const delivered = { delivered: { fault: 'change-number' as const, change: '$.n 1 → 2' } };

test('a delivered fault and a passing test is a WEAKNESS_CANDIDATE', () => {
  const run = runOf([rec('a', 'passed')], [w('a', 0, 0, 1000)], [ev(500, delivered)]);
  const r = classify('a', planned, run, attributeRun(run, opts), new Map(), new Set());
  assert.equal(r.outcome, 'WEAKNESS_CANDIDATE');
});

test('a delivered fault and an assertion failure is DETECTED (assertion); a test timeout is DETECTED (timeout)', () => {
  const failed = runOf([rec('a', 'failed', ['Error: expect(locator).toHaveText(expected) failed'])], [w('a', 0, 0, 1000)], [ev(500, delivered)]);
  assert.deepEqual(
    [classify('a', planned, failed, attributeRun(failed, opts), new Map(), new Set())].map(r => [r.outcome, r.kind]),
    [['DETECTED', 'assertion']],
  );
  const timedOut = runOf([rec('a', 'timedOut', ['Test timeout of 30000ms exceeded.'])], [w('a', 0, 0, 1000)], [ev(500, delivered)]);
  assert.equal(classify('a', planned, timedOut, attributeRun(timedOut, opts), new Map(), new Set()).kind, 'timeout');
});

test('a fault that never reached the test is INCONCLUSIVE, never DETECTED', () => {
  const run = runOf([rec('a', 'failed', ['Error: expect(x).toBe(y)'])], [w('a', 0, 0, 1000)], [ev(500)]);
  assert.equal(classify('a', planned, run, attributeRun(run, opts), new Map(), new Set()).outcome, 'INCONCLUSIVE');
});

test('a fault delivered in the run but attributed to another test leaves this test INCONCLUSIVE', () => {
  const both: PlannedRun = { ...planned, tests: ['a', 'b'] };
  const run = runOf([rec('a', 'passed'), rec('b', 'failed', ['Error: expect(x).toBe(y)'])], [w('a', 0, 0, 1000), w('b', 1, 0, 1000)], [ev(500, delivered)]);
  const attributed = attributeRun(run, opts);
  assert.equal(classify('a', both, run, attributed, new Map(), new Set()).outcome, 'WEAKNESS_CANDIDATE');
  const b = classify('b', both, run, attributed, new Map(), new Set());
  assert.equal(b.outcome, 'INCONCLUSIVE');
  assert.match(b.detail, /fault not delivered/);
});

test('a delivery near a boundary makes the test INCONCLUSIVE', () => {
  const run = runOf([rec('a', 'passed')], [w('a', 0, 0, 1000)], [ev(995, delivered)]);
  assert.equal(classify('a', planned, run, attributeRun(run, opts), new Map(), new Set()).outcome, 'INCONCLUSIVE');
});

test('NOT_EXERCISED only for tests the baseline shows did not use the endpoint; silent tests are INCONCLUSIVE', () => {
  const run = runOf([], [], []);
  const other: PlannedRun = { ...planned, tests: [] };
  assert.equal(classify('z', other, run, attributeRun(run, opts), new Map(), new Set()).outcome, 'NOT_EXERCISED');
  assert.equal(classify('z', other, run, attributeRun(run, opts), new Map(), new Set(['z'])).outcome, 'INCONCLUSIVE');
});

test('a failure under a fault with an unstable baseline is INCONCLUSIVE (judgeStability on baseline + clean rerun)', () => {
  const baseline = runOf([rec('a', 'passed')], [], []);
  const confirm = runOf([rec('a', 'failed', ['boom'])], [], []);
  const unstable = unstableTests(baseline, confirm, ['a']);
  assert.match(unstable.get('a') ?? '', /R4-unstable/);
  assert.equal(unstableTests(baseline, runOf([rec('a', 'passed')], [], []), ['a']).size, 0);
  const failed = runOf([rec('a', 'failed', ['Error: expect(x).toBe(y)'])], [w('a', 0, 0, 1000)], [ev(500, delivered)]);
  assert.equal(classify('a', planned, failed, attributeRun(failed, opts), unstable, new Set()).outcome, 'INCONCLUSIVE');
});

test('ambiguous baseline requests put their tests in the rerun, and the budget is listed as skipped', () => {
  const base = runOf([rec('a', 'passed'), rec('b', 'passed')], [w('a', 0, 0, 1000), w('b', 0, 1002, 2000)], [ev(500), ev(1001)]);
  const usage = endpointUsage(attributeRun(base, opts));
  assert.deepEqual([...usage.get(E)!.tests], ['a']);
  assert.ok(usage.get(E)!.near.has('b'));
  const plan = planRuns(usage, new Set(['a', 'b']), new Map([[E, [{ status: 200, body: { n: 1, list: [1] } }]]]), 2);
  assert.equal(plan.runs.length, 2);
  assert.deepEqual(plan.runs[0]!.tests.sort(), ['a', 'b']);
  assert.deepEqual(plan.skipped.map(s => s.reason), ['over --max-runs']);
});

test('the report never says ACCEPT and lists R2, R3 and R6 as unsupported', () => {
  const report: QuickReport = {
    tool: 'safety-gate-quick-mode', preview: true, config: 'c', warnings: [],
    baseline: { tests: 0, passed: 0, failed: [], expectedFailures: [], skipped: 0, seconds: 0 },
    interception: { requests: 0, jsonRequests: 0, attributed: 0, unattributed: 0, endpoints: 0 },
    runs: [], skippedRuns: [], results: [], unsupported: [...UNSUPPORTED], projectsNotRun: [], firstFindingSeconds: null, totalSeconds: 0,
  };
  const md = toMarkdown(report);
  assert.doesNotMatch(md.replace(/never returns ACCEPT/g, ''), /ACCEPT/);
  for (const rule of ['R2', 'R3', 'R6']) assert.match(md, new RegExp(`\\*\\*${rule}\\*\\*`));
});

test('the report lists weakness candidates first, counts NOT_EXERCISED without rows, and names projects not run', () => {
  const r = (test: string, outcome: Result['outcome']) => ({ test, endpoint: E, fault: 'drop-item' as const, outcome, kind: outcome === 'DETECTED' ? 'assertion' as const : undefined, detail: 'd', title: `title-${test}` });
  const report: QuickReport = {
    tool: 'safety-gate-quick-mode', preview: true, config: 'c', warnings: [],
    baseline: { tests: 3, passed: 3, failed: [], expectedFailures: [], skipped: 0, seconds: 0 },
    interception: { requests: 1, jsonRequests: 1, attributed: 1, unattributed: 0, endpoints: 1 },
    runs: [], skippedRuns: [], unsupported: [...UNSUPPORTED], projectsNotRun: ['firefox'], firstFindingSeconds: 3, totalSeconds: 9,
    results: [r('d', 'DETECTED'), r('n', 'NOT_EXERCISED'), r('w', 'WEAKNESS_CANDIDATE')],
  };
  const md = toMarkdown(report);
  assert.ok(md.indexOf('title-w') < md.indexOf('title-d'));
  assert.doesNotMatch(md, /title-n/);
  assert.match(md, /NOT_EXERCISED: 1/);
  assert.match(md, /Projects not run[\s\S]*`firefox`/);
});

test('weakness candidates are grouped by fault and endpoint, one item per cause, largest first', () => {
  const E2 = 'GET http://h/b';
  const r = (test: string, endpoint: string, fault: Result['fault'], outcome: Result['outcome'] = 'WEAKNESS_CANDIDATE') =>
    ({ test, endpoint, fault, outcome, detail: `passed although its answer changed: change-${test}`, title: `title-${test}` });
  const results = [r('a', E, 'drop-item'), r('b', E2, 'http-500'), r('c', E2, 'http-500'), r('d', E2, 'drop-item', 'DETECTED'), r('e', E, 'http-500')];
  const groups = groupWeakness(results);
  assert.deepEqual(groups.map(g => [g.fault, g.endpoint, g.results.map(x => x.test)]), [['http-500', E2, ['b', 'c']], ['drop-item', E, ['a']], ['http-500', E, ['e']]]);
  const report: QuickReport = {
    tool: 'safety-gate-quick-mode', preview: true, config: 'c', warnings: [],
    baseline: { tests: 5, passed: 5, failed: [], expectedFailures: [], skipped: 0, seconds: 0 },
    interception: { requests: 1, jsonRequests: 1, attributed: 1, unattributed: 0, endpoints: 2 },
    runs: [], skippedRuns: [], unsupported: [...UNSUPPORTED], projectsNotRun: [], firstFindingSeconds: 3, totalSeconds: 9, results,
  };
  const md = toMarkdown(report);
  assert.match(md, /## Weakness candidates \(4 in 3 groups\)/);
  assert.match(md, new RegExp(`### http-500 on \`${E2}\`: 2 tests still passed\\n\\nFirst change seen: change-b\\n\\n- title-b\\n- title-c`));
  const term = terminalSummary(report, 'report.md', []);
  assert.match(term, new RegExp(`http-500 on ${E2}: 2 tests still passed`));
  assert.equal(term.match(/http-500 on GET http:\/\/h\/b/g)!.length, 1);
  assert.equal(progressLine(2, 5, { endpoint: E2, fault: 'http-500' }, results, 98.2), `  [2/5] http-500 on ${E2}: 4 weakness candidates, 1 failed (to confirm), 0 inconclusive (98 s)`);
});

// ---- Playwright version ----

test('--test-list needs Playwright 1.56 or newer; an unreadable version is refused', () => {
  for (const v of ['1.56.0', '1.56.0-beta-1', '1.60.2', '1.65.1', '2.0.0']) assert.equal(supportsTestList(v), true, v);
  for (const v of ['1.55.1', '1.40.0', '0.99.0', 'unknown', '']) assert.equal(supportsTestList(v), false, v);
});

// ---- processes ----

// Quick Mode is PID 100, started at t=10 000. A user's dev server (PID 50) was already running and is reused.
const T0 = 10_000;
const proc = (pid: number, ppid: number, start: number, pgid = pid, command = `p${pid}`): ProcessInfo => ({ pid, ppid, pgid, start, command });
const machine: ProcessInfo[] = [
  proc(1, 0, 0),
  proc(50, 1, 5_000, 50, 'node dev-server.js'), // existed before Quick Mode: reused through reuseExistingServer
  proc(51, 50, 20_000, 50, 'node dev-server-child.js'), // started later, but under the user's server
  proc(100, 1, T0, 100, 'node quick'),
  proc(110, 100, 20_000, 110, 'node playwright test'), // runner: own group
  proc(111, 110, 21_000, 110, 'node worker'), // worker: runner's group
  proc(120, 111, 22_000, 120, 'chrome --spki-list=K'), // browser: own group
  proc(121, 120, 22_100, 120, 'chrome --type=renderer'),
  proc(130, 110, 20_500, 130, 'sh -c node demo-app/server.ts'), // webServer: own group
  proc(131, 130, 20_600, 130, 'node demo-app/server.ts'),
  proc(140, 1, 23_000, 140, 'chrome --type=gpu'), // orphan: its parent (139) died, it was recorded
  proc(150, 110, 1_000, 150, 'old process whose parent PID 110 was reused'),
];

test('treeOf takes Quick Mode\'s children and their descendants, never a process older than Quick Mode or its parent', () => {
  const found = treeOf(100, machine, [{ pid: 140, start: 23_000 }], T0).map(p => p.pid).sort((a, b) => a - b);
  assert.deepEqual(found, [110, 111, 120, 121, 130, 131, 140]);
});

test('treeOf for a dead run uses only its recorded processes, and a reused PID (other start time) does not count', () => {
  // 140 was recorded with another start time: PID 140 now belongs to a different process.
  const recorded = [{ pid: 110, start: 20_000 }, { pid: 140, start: 99_000 }];
  assert.deepEqual(treeOf(undefined, machine, recorded, T0).map(p => p.pid).sort((a, b) => a - b), [110, 111, 120, 121, 130, 131]);
});

test('a dead parent owns only children started before it was last seen alive; later ones are uncertain and never stopped', () => {
  // 139 was recorded (seen alive at 23 500) and has died. 140 started while it was alive: certainly ours. PID 139 was
  // then reused by an unrelated program, which started 145 (and 145 started 146) and exited too.
  const m = [
    ...machine.filter(p => p.pid !== 140),
    proc(140, 139, 23_000, 140, 'chrome --type=gpu'),
    proc(145, 139, 30_000, 145, 'unrelated child of a reused PID'),
    proc(146, 145, 30_500, 145, 'its child'),
  ];
  const tree = treeOf(100, m, [{ pid: 139, start: 22_500, seen: 23_500 }], T0);
  const byPid = new Map(tree.map(p => [p.pid, p]));
  assert.equal(byPid.get(140)?.uncertain, undefined);
  assert.equal(byPid.get(145)?.uncertain, true);
  assert.equal(byPid.get(146)?.uncertain, true);
  // Quick Mode's own live children are never uncertain, whenever they started.
  assert.ok([110, 111, 120, 121, 130, 131].every(pid => byPid.has(pid) && !byPid.get(pid)!.uncertain));
  // A state file from an older version has no `seen`: every child of a dead parent is uncertain.
  assert.equal(treeOf(100, m, [{ pid: 139, start: 22_500 }], T0).find(p => p.pid === 140)?.uncertain, true);
  // Uncertain processes are listed but left out of the stop command.
  const commands = stopCommands(tree.filter(p => [140, 145, 146].includes(p.pid))).join(' ');
  assert.match(commands, /140/);
  assert.doesNotMatch(commands, /145|146/);
  assert.deepEqual(stopCommands(tree.filter(p => p.uncertain)), []);
});

test('on Linux the kill plan stops whole groups led by tree members, never Quick Mode\'s own group or a reused server', () => {
  const tree = treeOf(100, machine, [{ pid: 140, start: 23_000 }], T0);
  const plan = posixKillPlan(tree, 100);
  assert.deepEqual(plan.groups.sort((a, b) => a - b), [110, 120, 130, 140]);
  assert.deepEqual(plan.pids, []);
  assert.ok(!plan.groups.includes(50) && !plan.groups.includes(100));
  // A tree member that stayed in Quick Mode's own group is stopped on its own, not through the group.
  const plan2 = posixKillPlan([proc(160, 100, 20_000, 100)], 100);
  assert.deepEqual(plan2, { groups: [], pids: [160] });
});

// ---- browser selection (the same source text the temporary config uses) ----

test('a project\'s browser: project browserName, then top-level browserName, then defaultBrowserType, then chromium', () => {
  type Use = Record<string, string> | undefined;
  const browserOf = new Function(`return ${BROWSER_OF_SOURCE}`)() as (use: Use, top: Use) => string;
  const firefoxDevice = { defaultBrowserType: 'firefox' };
  // An explicit top-level browserName wins over a project's device default, as in Playwright.
  assert.equal(browserOf(firefoxDevice, { browserName: 'chromium' }), 'chromium');
  assert.equal(browserOf({ defaultBrowserType: 'chromium' }, { browserName: 'firefox' }), 'firefox');
  assert.equal(browserOf({ browserName: 'webkit', defaultBrowserType: 'chromium' }, { browserName: 'firefox' }), 'webkit');
  assert.equal(browserOf(firefoxDevice, {}), 'firefox');
  assert.equal(browserOf({}, { defaultBrowserType: 'webkit' }), 'webkit');
  assert.equal(browserOf({ defaultBrowserType: 'firefox' }, { defaultBrowserType: 'webkit' }), 'firefox');
  assert.equal(browserOf(undefined, undefined), 'chromium');
  assert.equal(browserOf(undefined, { browserName: 'firefox' }), 'firefox');
});
