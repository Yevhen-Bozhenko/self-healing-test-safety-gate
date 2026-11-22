/**
 * Process cleanup with real processes and short time limits. Each test checks that nothing it started is left running.
 *
 * Usage: npm run test:processes   (needs port 4173 free, takes under a minute)
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import {
  APP_PORT, assertAppPortFree, cleanEnv, commandLine, descendants, isAlive, listeners, PortInUseError, processTable, runNode, serveApp,
  type ProcessInfo, type Root,
} from './processes.js';

const repo = path.resolve(import.meta.dirname, '..');
const fixtures = path.join(import.meta.dirname, 'fixtures');
const playwright = createRequire(import.meta.url).resolve('@playwright/test/cli');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-processes-'));
const logFile = (name: string) => path.join(tmp, `${name}.log`);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const tsx = ['--import', 'tsx'];

async function waitFor<T>(what: string, probe: () => Promise<T | undefined>, ms: number): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) {
    const value = await probe();
    if (value !== undefined) return value;
  }
  throw new Error(`timed out waiting for ${what}`);
}

const assertGone = (processes: readonly ProcessInfo[]) => {
  const alive = processes.filter(p => isAlive(p.pid));
  assert.deepEqual(alive.map(p => `${p.name} (${p.pid})`), [], 'left running');
};

before(() => assertAppPortFree());
after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  assert.deepEqual(listeners(APP_PORT), [], `port ${APP_PORT} is free at the end`);
});

test('a hanging Playwright run is killed at the time limit, with its browser and app server', async () => {
  let root: Root | undefined;
  const run = runNode([playwright, 'test', '--config', path.join(fixtures, 'hang.config.ts')], {
    cwd: fixtures, env: cleanEnv(), timeoutMs: 25_000, logFile: logFile('hang'), onStart: r => { root = r; },
  });
  // While it hangs, Playwright, the app server and a browser are all ours.
  const running = await waitFor('a browser and the app server', async () => {
    const owned = descendants(await processTable(), root!);
    const server = listeners(APP_PORT)[0];
    return owned.some(p => /chrom|headless/i.test(p.name)) && server !== undefined && owned.some(p => p.pid === server) ? owned : undefined;
  }, 22_000);
  const result = await run;
  assert.equal(result.timedOut, true);
  assertGone(running);
  assert.deepEqual(listeners(APP_PORT), []);
  // The killed run's log is kept.
  assert.match(fs.readFileSync(logFile('hang'), 'utf8'), /page open, hanging/);
});

test('a child and its grandchild are terminated at the time limit', async () => {
  const result = await runNode([...tsx, path.join(fixtures, 'spawn-tree.ts')], {
    cwd: repo, env: cleanEnv(), timeoutMs: 6_000, logFile: logFile('tree'),
  });
  assert.equal(result.timedOut, true);
  const grandchild = Number(/grandchild: (\d+)/.exec(fs.readFileSync(logFile('tree'), 'utf8'))?.[1]);
  assert.ok(grandchild > 0, 'the fixture started its grandchild');
  assert.equal(isAlive(grandchild), false);
});

test('a server left holding the port after its parent exits is stopped, and the port is released', async () => {
  const result = await runNode([...tsx, path.join(fixtures, 'stubborn-server.ts'), String(APP_PORT), '--detach'], {
    cwd: repo, env: cleanEnv(), timeoutMs: 30_000, logFile: logFile('detach'),
  });
  assert.equal(result.timedOut, false);
  assert.equal(result.code, 0);
  const server = Number(/left behind: (\d+)/.exec(fs.readFileSync(logFile('detach'), 'utf8'))?.[1]);
  assert.ok(result.leftovers.some(p => p.pid === server), `the detached server ${server} is reported as a leftover`);
  assert.equal(isAlive(server), false);
  assert.deepEqual(listeners(APP_PORT), []);
});

test('an unrelated process on the app port is reported, never killed', async () => {
  // Started outside the runner, so not ours.
  const stranger = spawn(process.execPath, [...tsx, path.join(fixtures, 'stubborn-server.ts'), String(APP_PORT)], { cwd: repo, stdio: 'ignore', windowsHide: true });
  try {
    await waitFor('the stranger to listen', async () => (listeners(APP_PORT).includes(stranger.pid!) ? true : undefined), 15_000);
    assert.throws(() => assertAppPortFree(), (error: unknown) => error instanceof PortInUseError && error.message.includes(`PID ${stranger.pid}`));
    await assert.rejects(serveApp('', {}, logFile('refused')), PortInUseError);
    // Our own run cleans up only after itself.
    const result = await runNode(['-e', 'console.log("ok")'], { cwd: repo, env: cleanEnv(), timeoutMs: 10_000, logFile: logFile('ok') });
    assert.deepEqual(result.leftovers, []);
    assert.equal(isAlive(stranger.pid!), true, 'the stranger is still running');
    assert.deepEqual(listeners(APP_PORT), [stranger.pid]);
  } finally {
    stranger.kill('SIGKILL');
    await waitFor('the stranger to stop', async () => (listeners(APP_PORT).length === 0 ? true : undefined), 10_000);
  }
});

test("the healer's app runs from stdin: its command line and working folder name no project file", async () => {
  const source = fs.readFileSync(path.join(repo, 'demo-app/server.ts'), 'utf8');
  const app = await serveApp(source, { APP_UI: 'relabel', APP_DEFECT: 'wrong-total' }, logFile('serve'));
  try {
    const page = await (await fetch(`http://127.0.0.1:${APP_PORT}/`)).text();
    assert.match(page, /Complete purchase/, 'the relabelled UI is served');
    const command = commandLine(app.root.pid);
    assert.ok(command.length > 0, 'the command line can be read');
    assert.doesNotMatch(command, /server\.ts|demo-app|wrong-total|relabel/i);
    assert.ok(!command.toLowerCase().includes(repo.toLowerCase()), command);
  } finally {
    await app.stop();
  }
  assert.equal(isAlive(app.root.pid), false);
  assert.deepEqual(listeners(APP_PORT), []);
  assert.match(fs.readFileSync(logFile('serve'), 'utf8'), /ui=relabel, defect=wrong-total/, 'the build is in the runner log, not in the workspace');
});

test('after all of that, a normal run works', async () => {
  const result = await runNode(['-e', 'console.log("still fine")'], { cwd: repo, env: cleanEnv(), timeoutMs: 10_000, logFile: logFile('normal') });
  assert.deepEqual({ code: result.code, timedOut: result.timedOut, leftovers: result.leftovers }, { code: 0, timedOut: false, leftovers: [] });
  assertAppPortFree();
});
