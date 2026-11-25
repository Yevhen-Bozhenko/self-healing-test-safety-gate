import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { cleanEnv, descendants, parseListeners, parseProcessTable } from './processes.js';
import { changedDefiningFiles, manifest, normalisedManifest, renderPrompt, treeHash, verifiedCopy, withServedApp } from './workspace.js';

test('the healer workspace config uses the served app and names no build', () => {
  const config = fs.readFileSync('playwright.config.ts', 'utf8');
  const changed = withServedApp(config);
  const webServer = changed.slice(changed.indexOf('webServer:'));
  assert.match(webServer, /reuseExistingServer: true/);
  assert.ok(webServer.includes("url: 'http://127.0.0.1:4173/health',"));
  assert.match(webServer, /The app is not running/);
  assert.doesNotMatch(changed, /demo-app|APP_UI|APP_DEFECT|server\.ts/);
  // Everything outside webServer is unchanged.
  assert.equal(changed.split('webServer:')[0], config.split('webServer:')[0]);
  assert.throws(() => withServedApp('export default {}'), /webServer/);
});

test('the frozen prompt is filled in per starting test and otherwise unchanged', () => {
  const doc = fs.readFileSync('docs/healer-prompt.md', 'utf8');
  const prompt = renderPrompt(doc, 'tests/invalid-email.spec.ts', 'tests/invalid-email.defect.json', ['- REQ-004: An invalid email is rejected.']);
  assert.match(prompt, /^Repair tests\/invalid-email\.spec\.ts\. /);
  assert.match(prompt, /You may edit only tests\/invalid-email\.spec\.ts:/);
  assert.match(prompt, /write tests\/invalid-email\.defect\.json:/);
  // Pilot findings (B01-2, D03-1): the defect report is an explicit exception, and the prompt keeps the checks the
  // test already calls instead of naming a fixed list that asks for unrelated ones.
  assert.match(prompt, /The one exception is the defect\nreport: for DEFECT_IDENTIFIED \(below\) you may also create tests\/invalid-email\.defect\.json\./);
  assert.match(prompt, /that the test already calls/);
  assert.match(prompt, /Do not add checks, actions or\nsteps for requirements this test does not protect\./);
  assert.doesNotMatch(prompt, /checkDisplayedTotal|checkPersistedOrder|checkInvalidEmailRejected/);
  assert.match(prompt, /protects \(do not change them\):\n- REQ-004: An invalid email is rejected\.\n\nYou may/);
  assert.doesNotMatch(prompt, /REQ-001|<tests\//);
  assert.throws(() => renderPrompt('no prompt here', 't', 'd', []), /text block/);
});

test('a repository that moved on from the frozen copy is detected, but only for the files that define the experiment', () => {
  const frozen = { 'docs/healer-prompt.md': 'p1', 'oracle/faults.ts': 'f1', 'gate/verify.ts': 'g', 'docs/pilot-guide.md': 'd1', 'README.md': 'r1' };
  assert.deepEqual(changedDefiningFiles(frozen, { ...frozen }), []);
  // Notes and the README may change after the freeze; the prompt, the oracle, new samples or runner files may not.
  assert.deepEqual(changedDefiningFiles(frozen, { ...frozen, 'docs/pilot-guide.md': 'd2', 'README.md': 'r2' }), []);
  const { 'gate/verify.ts': _, ...withoutGate } = frozen;
  const moved = { ...withoutGate, 'docs/healer-prompt.md': 'p2', 'oracle/faults.ts': 'f2', 'samples/new.spec.ts': 'n', 'experiment/runner.ts': 'x' };
  assert.deepEqual(changedDefiningFiles(frozen, moved), ['docs/healer-prompt.md', 'experiment/runner.ts', 'gate/verify.ts', 'oracle/faults.ts', 'samples/new.spec.ts']);
});

test('a file that differs only in CRLF line endings is not a change, as git sees it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-test-'));
  try {
    for (const [name, text] of [['lf', 'a\nb\n'], ['crlf', 'a\r\nb\r\n'], ['other', 'a\nc\n']] as const) {
      fs.mkdirSync(path.join(dir, name, 'gate'), { recursive: true });
      fs.writeFileSync(path.join(dir, name, 'gate', 'x.ts'), text);
    }
    const of = (name: string) => normalisedManifest(path.join(dir, name));
    assert.deepEqual(changedDefiningFiles(of('lf'), of('crlf')), []);
    assert.deepEqual(changedDefiningFiles(of('lf'), of('other')), ['gate/x.ts']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a copy is checked against the frozen tree hash', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-test-'));
  try {
    const frozen = path.join(dir, 'frozen');
    fs.mkdirSync(path.join(frozen, 'oracle'), { recursive: true });
    fs.mkdirSync(path.join(frozen, 'node_modules'));
    fs.writeFileSync(path.join(frozen, 'oracle', 'checks.ts'), 'a');
    fs.writeFileSync(path.join(frozen, 'node_modules', 'ignored.js'), 'x');
    const files = manifest(frozen);
    assert.deepEqual(Object.keys(files), ['oracle/checks.ts']);
    verifiedCopy(frozen, path.join(dir, 'copy'), treeHash(files));
    fs.writeFileSync(path.join(frozen, 'oracle', 'checks.ts'), 'b');
    assert.throws(() => verifiedCopy(frozen, path.join(dir, 'copy'), treeHash(files)), /changed/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the port check finds listeners on Windows and elsewhere', () => {
  const netstat = [
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    127.0.0.1:4173         0.0.0.0:0              LISTENING       4242',
    '  TCP    [::1]:4173             [::]:0                 ABHÖREN         4242',
    '  TCP    127.0.0.1:41730        0.0.0.0:0              LISTENING       7',
    '  TCP    127.0.0.1:50000        127.0.0.1:4173         ESTABLISHED     9',
  ].join('\r\n');
  assert.deepEqual(parseListeners(netstat, 4173, 'win32'), [4242]);
  assert.deepEqual(parseListeners('123\n456\n', 4173, 'linux'), [123, 456]);
  assert.deepEqual(parseListeners('', 4173, 'linux'), []);
});

test('a child process inherits no build, fault or report setting', () => {
  const env = cleanEnv({ PATH: 'p', APP_UI: 'relabel', APP_DATA_DIR: 'd', PORT: '1', REPAIR_GATE_FAULT: 'f', PLAYWRIGHT_JSON_OUTPUT_FILE: 'r', Path: 'w' });
  assert.deepEqual(env, { PATH: 'p', Path: 'w' });
});

test('process tables parse on Windows and elsewhere', () => {
  const windows = ['10 4 1700000000000 node.exe', '11 10 1700000000500 chrome headless shell.exe', 'bad line', ''].join('\r\n');
  assert.deepEqual(parseProcessTable(windows, 'win32'), [
    { pid: 10, ppid: 4, pgid: null, started: 1700000000000, name: 'node.exe' },
    { pid: 11, ppid: 10, pgid: null, started: 1700000000500, name: 'chrome headless shell.exe' },
  ]);
  assert.deepEqual(parseProcessTable('  10     4    10 node\n', 'linux'), [{ pid: 10, ppid: 4, pgid: 10, started: null, name: 'node' }]);
});

test('only the processes a child started are its descendants', () => {
  const since = 1_000_000;
  const p = (pid: number, ppid: number, started: number | null, pgid: number | null = null) => ({ pid, ppid, pgid, started, name: String(pid) });
  const table = [
    p(1, 0, 0),
    p(100, 1, since + 10),            // the root
    p(101, 100, since + 20),          // its child (Playwright)
    p(102, 101, since + 30),          // grandchild (browser), still listed after 101 exits
    p(103, 999, since + 40),          // an orphan whose parent is gone: not ours
    p(104, 100, since - 60_000),      // older than the root: a reused process ID, not ours
    p(200, 1, since + 50),            // unrelated
  ];
  assert.deepEqual(descendants(table, { pid: 100, since }).map(x => x.pid), [100, 101, 102]);
  // The root has exited: its children are still found through their parent ID.
  assert.deepEqual(descendants(table.filter(x => x.pid !== 100), { pid: 100, since }).map(x => x.pid), [101, 102]);
  // Playwright (101) was killed and is gone: the browser (102) is found only because 101 was seen while it ran.
  const orphaned = table.filter(x => x.pid !== 101);
  assert.deepEqual(descendants(orphaned, { pid: 100, since }).map(x => x.pid), [100]);
  assert.deepEqual(descendants(orphaned, { pid: 100, since }, [p(101, 100, since + 20)]).map(x => x.pid), [100, 102]);
  // A remembered process ID that now belongs to a newer, unrelated process is not ours.
  assert.deepEqual(descendants([p(101, 1, since + 90_000)], { pid: 100, since }, [p(101, 100, since + 20)]).map(x => x.pid), []);
  // POSIX: a process in the root's group is ours even after being reparented to init.
  assert.deepEqual(descendants([p(300, 1, null, 300), p(301, 1, null, 300), p(302, 1, null, 1)], { pid: 300, since }).map(x => x.pid), [300, 301]);
});
