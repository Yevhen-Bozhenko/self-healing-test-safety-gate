/**
 * Starting and stopping child processes.
 *
 * The runner only kills what it started: its child and everything the child started, even after the child has exited.
 * It never kills a process because of its name or port. If something else is on the app port, it stops and says who.
 */
import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { stripTypeScriptTypes } from 'node:module';
import { promisify } from 'node:util';
import type { Build } from '../gate/run-spec.js';

const execFileAsync = promisify(execFile);

/** The demo app's port, as in playwright.config.ts. */
export const APP_PORT = 4173;

/** Variables that pick the build, fault or report. Children never inherit them from the operator's shell. */
const LEAKY = [/^APP_/, /^PORT$/, /^REPAIR_GATE_/, /^PLAYWRIGHT_/];

export function cleanEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !LEAKY.some(pattern => pattern.test(key.toUpperCase()))));
}

// ---- The port ----

/** PIDs listening on `port`, from `netstat -ano -p tcp` (Windows) or `lsof -t` (elsewhere). */
export function parseListeners(output: string, port: number, platform: NodeJS.Platform): number[] {
  const pids = platform === 'win32'
    // Listening sockets have remote address 0.0.0.0:0 or [::]:0. The state column is localised, so we don't read it.
    ? [...output.matchAll(/^\s*TCP\s+\S+:(\d+)\s+(?:0\.0\.0\.0|\[::\]):0\s+\S+\s+(\d+)\s*$/gm)].filter(m => Number(m[1]) === port).map(m => Number(m[2]))
    : output.split('\n').map(line => Number(line.trim())).filter(pid => pid > 0);
  return [...new Set(pids)];
}

export function listeners(port: number): number[] {
  const run = process.platform === 'win32'
    ? spawnSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8' })
    : spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' });
  if (run.error) throw new Error(`cannot check port ${port}: ${run.error.message}`);
  return parseListeners(run.stdout, port, process.platform);
}

export function commandLine(pid: number): string {
  const run = process.platform === 'win32'
    ? spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`], { encoding: 'utf8' })
    : spawnSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' });
  return run.stdout?.trim() ?? '';
}

export class PortInUseError extends Error {}

/** Throws if anything is on the app port. Kills nothing: it isn't ours. */
export function assertAppPortFree(port = APP_PORT): void {
  const pids = listeners(port);
  if (pids.length === 0) return;
  const who = pids.map(pid => `PID ${pid}: ${commandLine(pid) || 'unknown'}`).join('; ');
  throw new PortInUseError(`port ${port} is in use (${who}). The runner stops only processes it started; stop this one and run again`);
}

// ---- What a child started ----

export interface ProcessInfo {
  pid: number;
  ppid: number;
  /** Process group (POSIX only). */
  pgid: number | null;
  /** Start time in ms (Windows only). */
  started: number | null;
  name: string;
}

/** Windows: "pid ppid startedMs name" lines from WINDOWS_TABLE. POSIX: `ps -A -o pid=,ppid=,pgid=,comm=`. */
export function parseProcessTable(output: string, platform: NodeJS.Platform): ProcessInfo[] {
  return output.split(/\r?\n/).flatMap(line => {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) return [];
    const [a, b, c, ...rest] = parts.map(String);
    const numbers = [a, b, c].map(Number);
    if (numbers.some(n => !Number.isInteger(n))) return [];
    const [pid, ppid, third] = numbers as [number, number, number];
    return [platform === 'win32'
      ? { pid, ppid, pgid: null, started: third, name: rest.join(' ') }
      : { pid, ppid, pgid: third, started: null, name: rest.join(' ') }];
  });
}

const WINDOWS_TABLE = "Get-CimInstance Win32_Process | ForEach-Object { if ($_.CreationDate) { '{0} {1} {2} {3}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(), $_.Name } }";

export async function processTable(): Promise<ProcessInfo[]> {
  const [command, args] = process.platform === 'win32'
    ? ['powershell', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_TABLE]]
    : ['ps', ['-A', '-o', 'pid=,ppid=,pgid=,comm=']];
  const { stdout } = await execFileAsync(command, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  return parseProcessTable(stdout, process.platform);
}

/** A child the runner spawned, and when. Nothing it started can be older. */
export interface Root {
  pid: number;
  since: number;
}

/** Allowed difference between our clock and the OS start times. */
const SLACK_MS = 1_000;

const sameStart = (a: number | null, b: number | null): boolean => a === null || b === null || Math.abs(a - b) <= SLACK_MS;

/**
 * The live processes in `table` that belong to the root: the root, and every process whose parent is ours (or that
 * is in the root's process group on POSIX). A child must be younger than its parent, so a reused PID is never ours.
 *
 * `known` are processes seen earlier. On Windows an orphan keeps its dead parent's PID, so a browser whose
 * Playwright process was killed can only be found through that remembered parent.
 */
export function descendants(table: readonly ProcessInfo[], root: Root, known: readonly ProcessInfo[] = []): ProcessInfo[] {
  const owned = new Map<number, ProcessInfo>([[root.pid, { pid: root.pid, ppid: -1, pgid: null, started: null, name: 'root' }]]);
  for (const k of known) if (k.pid !== root.pid) owned.set(k.pid, k);
  const isOwned = (p: ProcessInfo): boolean => {
    const entry = owned.get(p.pid);
    if (!entry) return false;
    return p.pid === root.pid ? p.started === null || p.started >= root.since - SLACK_MS : sameStart(entry.started, p.started);
  };
  // A remembered PID now used by another process: forget it, so we never adopt that process or its children.
  for (const p of table) if (owned.has(p.pid) && !isOwned(p)) owned.delete(p.pid);
  for (let grew = true; grew;) {
    grew = false;
    for (const p of table) {
      if (p.pid === process.pid || owned.has(p.pid)) continue;
      const parent = owned.get(p.ppid);
      const child = parent !== undefined
        && (p.started === null || (p.started >= root.since - SLACK_MS && p.started >= (parent.started ?? root.since) - SLACK_MS));
      if (child || p.pgid === root.pid) {
        owned.set(p.pid, p);
        grew = true;
      }
    }
  }
  return table.filter(isOwned);
}

function kill(pid: number): void {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { encoding: 'utf8' });
    return;
  }
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, 'SIGKILL');
    } catch {
      // already gone, or not a process group leader
    }
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** Kills the root and everything it started, waits until they're gone, and returns what was running. */
export async function killOwned(root: Root, known: readonly ProcessInfo[] = []): Promise<ProcessInfo[]> {
  const found = descendants(await processTable(), root, known);
  for (const p of found) kill(p.pid);
  for (let i = 0; i < 50 && found.some(p => isAlive(p.pid)); i++) await sleep(100);
  const survivors = found.filter(p => isAlive(p.pid));
  if (survivors.length) throw new Error(`could not stop ${survivors.map(p => `${p.name} (PID ${p.pid})`).join(', ')}`);
  return found;
}

// On Ctrl+C, stop the children that are still running.
const live = new Set<Launched>();
let exitHookInstalled = false;
function track(launched: Launched): void {
  live.add(launched);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  const stopAll = () => {
    // Only the live trees. A remembered PID may belong to someone else by now; orphans show up at the next port check.
    for (const l of live) kill(l.root.pid);
  };
  process.once('exit', stopAll);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      stopAll();
      process.exit(130);
    });
  }
}

/** How often we note what a running child has started, so its orphans can be found later. */
const WATCH_MS = 2_000;

interface Launched {
  child: ChildProcess;
  root: Root;
  /** Everything the child was seen to start, by PID. */
  seen: Map<number, ProcessInfo>;
  /** Kills the child and everything it started, and closes the log. Returns what was running. */
  finish: () => Promise<ProcessInfo[]>;
}

function launch(args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv; logFile: string; stdin?: string }): Launched {
  const log = fs.openSync(options.logFile, 'a');
  const since = Date.now();
  const child = spawn(process.execPath, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: [options.stdin === undefined ? 'ignore' : 'pipe', log, log],
    // On POSIX, its own process group, so one kill reaches the whole group.
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  if (options.stdin !== undefined) child.stdin?.end(options.stdin);
  const root = { pid: child.pid ?? -1, since };
  const seen = new Map<number, ProcessInfo>();
  let watching = Promise.resolve();
  const watch = () => {
    watching = watching.then(async () => {
      for (const p of descendants(await processTable(), root, [...seen.values()])) if (p.pid !== root.pid) seen.set(p.pid, p);
    }).catch(() => undefined); // a failed listing just skips one sample
  };
  const watcher = setInterval(watch, WATCH_MS);
  let finished: Promise<ProcessInfo[]> | undefined;
  const launched: Launched = {
    child, root, seen,
    finish: () => {
      finished ??= (async () => {
        clearInterval(watcher);
        await watching;
        try {
          return await killOwned(root, [...seen.values()]);
        } finally {
          live.delete(launched);
          fs.closeSync(log);
        }
      })();
      return finished;
    },
  };
  track(launched);
  return launched;
}

export interface RunOutcome {
  code: number | null;
  timedOut: boolean;
  /** What the child left running when it ended, such as a browser or app server. Already killed. */
  leftovers: ProcessInfo[];
}

/** Runs `node <args>` with output to `logFile`. On timeout, or when it ends, everything it started is killed. */
export async function runNode(
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; logFile: string; onStart?: (root: Root) => void },
): Promise<RunOutcome> {
  const { child, root, finish } = launch(args, options);
  options.onStart?.(root);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    kill(root.pid);
  }, options.timeoutMs);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
    clearTimeout(timer);
    const leftovers = (await finish()).filter(p => p.pid !== root.pid);
    return { code, timedOut, leftovers };
  } finally {
    clearTimeout(timer);
    await finish();
  }
}

// ---- The app for the healer ----

export interface ServedApp {
  root: Root;
  /** Resolves if the server exits on its own. */
  exited: Promise<number | null>;
  stop: () => Promise<void>;
}

/**
 * Starts the demo app on `build` for the healer. The source is piped in on stdin and the process runs in the temp
 * folder, so its command line and working folder point to no file the healer could open.
 */
export async function serveApp(serverSource: string, build: Build, logFile: string, port = APP_PORT): Promise<ServedApp> {
  assertAppPortFree(port);
  const code = stripTypeScriptTypes(serverSource, { mode: 'strip' });
  const { child, root, finish } = launch(['--input-type=module', '-'], {
    cwd: os.tmpdir(), env: { ...cleanEnv(), ...build, PORT: String(port) }, logFile, stdin: code,
  });
  const exited = new Promise<number | null>(resolve => child.once('exit', resolve));
  let done = false;
  void exited.then(() => { done = true; });
  const stop = async () => { await finish(); };
  for (let i = 0; i < 100 && !done; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return { root, exited, stop };
    } catch {
      // not listening yet
    }
    await sleep(200);
  }
  await stop();
  throw new Error(`the app did not start on port ${port}; see ${logFile}`);
}
