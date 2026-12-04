/**
 * The processes Quick Mode starts: the Playwright runner (Quick Mode's own child), its workers, the browsers and the
 * project's webServer, all descendants of that runner.
 *
 * Only that tree is ever stopped. It is found by walking down from Quick Mode's own children, taking only processes
 * that started after Quick Mode did and after their parent did, so a process that existed before the run (a dev
 * server Playwright reused through reuseExistingServer, or anything else) can never be in it. On Linux and macOS
 * Playwright starts each browser and the webServer as the leader of its own process group, so every group whose
 * leader is in the tree is stopped as a whole (kill -- -<pgid>), and every other process in the tree on its own.
 *
 * While a Playwright run is going on, the tree (PID and start time of each process) is written to a state file in the
 * OS temp folder. If Quick Mode is killed hard, the next run reads it and lists what is still alive, even processes
 * that lost their parent; the start time makes sure a reused PID is not taken for one of them.
 *
 * A dead process of the tree still counts as a parent (on Windows an orphan keeps its dead parent's PID), but only for
 * processes that started before Quick Mode last saw that parent alive. A later one may be the child of an unrelated
 * process that reused the PID: it is listed as uncertain and never stopped.
 */
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface ProcessInfo {
  pid: number;
  ppid: number;
  /** Process group (Linux/macOS only). */
  pgid?: number;
  /** Start time, ms since epoch (to the second on Linux/macOS). */
  start: number;
  command: string;
  /**
   * Set by treeOf: it started after its (dead) parent was last seen alive, so it may be the child of an unrelated
   * process that reused the parent's PID. Listed, never stopped.
   */
  uncertain?: true;
}

export interface Recorded {
  pid: number;
  start: number;
  /** When a snapshot last saw it alive (ms since epoch). Missing in state files of older versions. */
  seen?: number;
}

interface State {
  pid: number;
  started: number;
  /** Every process seen in Quick Mode's tree during this run. */
  tree: Recorded[];
}

const STATE_DIR = path.join(os.tmpdir(), 'safety-gate-quick');
const stateFile = (pid: number) => path.join(STATE_DIR, `${pid}.json`);
const isWindows = process.platform === 'win32';
/** Start times from ps are whole seconds, and the runner's is taken from Date.now() at spawn. */
const START_TOLERANCE_MS = 2000;
/** Quick Mode's own start: nothing older is ever stopped. */
const QUICK_STARTED = Date.now() - Math.round(process.uptime() * 1000);

export const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

const WINDOWS_LIST = [
  '-NoProfile', '-NonInteractive', '-Command',
  'Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ p = $_.ProcessId; pp = $_.ParentProcessId; ' +
  's = $(if ($_.CreationDate) { [DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds() } else { 0 }); c = $_.CommandLine } } | ConvertTo-Json -Compress',
];
const POSIX_LIST = ['-eo', 'pid=,ppid=,pgid=,etime=,args='];

/** [[dd-]hh:]mm:ss to seconds. */
const etimeSeconds = (etime: string): number => {
  const [days, rest] = etime.includes('-') ? etime.split('-') as [string, string] : ['0', etime];
  return rest.split(':').map(Number).reduce((s, n) => s * 60 + n, 0) + Number(days) * 86400;
};

function parse(stdout: string, now: number): ProcessInfo[] {
  if (isWindows) {
    const rows = JSON.parse(stdout) as { p: number; pp: number; s: number; c: string | null }[];
    return (Array.isArray(rows) ? rows : [rows]).map(r => ({ pid: r.p, ppid: r.pp, start: r.s, command: r.c ?? '' }));
  }
  return stdout.split('\n').map(l => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(l)).filter(m => m !== null)
    .map(m => ({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), start: now - etimeSeconds(m[4]!) * 1000, command: m[5]! }));
}

/** Every process on the machine, synchronously (usable in an exit handler). Undefined if the OS cannot be asked. */
export function listProcesses(): ProcessInfo[] | undefined {
  const now = Date.now();
  const ps = isWindows
    ? spawnSync('powershell.exe', WINDOWS_LIST, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true })
    : spawnSync('ps', POSIX_LIST, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (ps.status !== 0 || !ps.stdout) return undefined;
  try {
    return parse(ps.stdout, now).filter(p => p.pid !== ps.pid);
  } catch {
    return undefined;
  }
}

/** The same, without blocking the event loop (the proxy runs in this process). */
function listProcessesAsync(): Promise<ProcessInfo[] | undefined> {
  const now = Date.now();
  return new Promise(resolve => {
    const child = isWindows
      ? execFile('powershell.exe', WINDOWS_LIST, { maxBuffer: 64 * 1024 * 1024, windowsHide: true }, done)
      : execFile('ps', POSIX_LIST, { maxBuffer: 64 * 1024 * 1024 }, done);
    function done(error: Error | null, stdout: string) {
      if (error || !stdout) return resolve(undefined);
      try {
        resolve(parse(stdout, now).filter(p => p.pid !== child.pid));
      } catch {
        resolve(undefined);
      }
    }
  });
}

const sameStart = (a: number, b: number) => Math.abs(a - b) <= START_TOLERANCE_MS;
const isOwnConsole = (p: ProcessInfo) => isWindows && /\\conhost\.exe/i.test(p.command);

/**
 * Quick Mode's tree: the children of `self` (Quick Mode; undefined for a run that no longer exists), the `recorded`
 * processes still alive with the same start time, and their descendants. A process is taken only if it started after
 * `notBefore` and not before its parent, so a process that existed before Quick Mode, or whose parent's PID was reused
 * by one of ours, is never in it.
 *
 * Dead recorded processes still count as parents (on Windows an orphan keeps its dead parent's PID), but a child that
 * started after the dead parent was last `seen` alive, or of a parent never seen alive, is marked `uncertain`: an
 * unrelated process may have reused the PID and started it. So are its descendants. Uncertain processes are never
 * stopped.
 */
export function treeOf(self: number | undefined, all: readonly ProcessInfo[], recorded: readonly Recorded[], notBefore: number): ProcessInfo[] {
  const parents = new Map<number, { start: number; seen: number; uncertain: boolean }>();
  const found = new Map<number, ProcessInfo>();
  const alive = new Set(all.map(p => p.pid));
  // A process in this snapshot is alive now: its children, at any start time, are its own.
  const take = (p: ProcessInfo) => {
    found.set(p.pid, p);
    parents.set(p.pid, { start: p.start, seen: Infinity, uncertain: p.uncertain === true });
  };
  for (const r of recorded) if (!alive.has(r.pid)) parents.set(r.pid, { start: r.start, seen: r.seen ?? -Infinity, uncertain: false });
  for (const p of all) {
    if (p.pid === self || p.start < notBefore - START_TOLERANCE_MS) continue;
    const rec = recorded.find(r => r.pid === p.pid);
    if ((self !== undefined && p.ppid === self && !isOwnConsole(p)) || (rec && sameStart(rec.start, p.start))) take(p);
  }
  for (let grew = true; grew;) {
    grew = false;
    for (const p of all) {
      const parent = parents.get(p.ppid);
      if (found.has(p.pid) || p.pid === self || !parent) continue;
      if (p.start < notBefore - START_TOLERANCE_MS || p.start < parent.start - START_TOLERANCE_MS) continue;
      take(parent.uncertain || p.start > parent.seen ? { ...p, uncertain: true } : p);
      grew = true;
    }
  }
  return [...found.values()];
}

/**
 * What to stop, on Linux/macOS: every process group whose leader is in the tree (browsers, webServer, the runner),
 * except Quick Mode's own group; and each process of the tree that is in none of those groups.
 */
export function posixKillPlan(tree: readonly ProcessInfo[], ownPgid: number | undefined): { groups: number[]; pids: number[] } {
  const ids = new Set(tree.map(p => p.pid));
  const groups = [...new Set(tree.filter(p => p.pgid !== undefined && p.pgid === p.pid && p.pgid !== ownPgid && ids.has(p.pgid)).map(p => p.pid))];
  const pids = tree.filter(p => p.pgid === undefined || !groups.includes(p.pgid)).map(p => p.pid);
  return { groups, pids };
}

function kill(tree: readonly ProcessInfo[], all: readonly ProcessInfo[]): void {
  tree = tree.filter(p => !p.uncertain);
  if (!tree.length) return;
  if (isWindows) {
    // Explicit PIDs, no /T: taskkill's tree walk trusts parent PIDs, which Windows reuses.
    spawnSync('taskkill.exe', ['/F', ...tree.flatMap(p => ['/PID', String(p.pid)])], { stdio: 'ignore', windowsHide: true });
    return;
  }
  const plan = posixKillPlan(tree, all.find(p => p.pid === process.pid)?.pgid);
  for (const g of plan.groups) try { process.kill(-g, 'SIGKILL'); } catch { /* already gone */ }
  for (const pid of plan.pids) try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
}

let state: State | undefined;
/** Playwright runners Quick Mode spawned that have not exited: its own children, known by PID from the spawn. */
const runners = new Set<number>();

/** Stops the runners by their exact PIDs: used when the OS cannot list processes. */
function killRunners(): void {
  if (!runners.size) return;
  if (isWindows) {
    spawnSync('taskkill.exe', ['/F', ...[...runners].flatMap(pid => ['/PID', String(pid)])], { stdio: 'ignore', windowsHide: true });
  } else {
    for (const pid of runners) try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}

function writeState(): void {
  if (!state) return;
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(stateFile(state.pid), JSON.stringify(state));
  } catch { /* the state is only a help for the next run */ }
}

/** Adds processes to the state, or updates when they were last seen alive (`seen`, the snapshot's time). */
function remember(processes: readonly { pid: number; start: number }[], seen: number): void {
  if (!state) return;
  for (const p of processes) {
    const known = state.tree.find(r => r.pid === p.pid && sameStart(r.start, p.start));
    if (known) known.seen = Math.max(known.seen ?? 0, seen);
    else state.tree.push({ pid: p.pid, start: p.start, seen });
  }
  if (processes.length) writeState();
}

export function beginState(): void {
  state = { pid: process.pid, started: QUICK_STARTED, tree: [] };
  writeState();
}

/** Records a runner as soon as it is spawned, then its tree a few seconds in and every 10 s while it runs. */
export function watchRun(pid: number | undefined): () => void {
  if (pid === undefined) return () => undefined;
  runners.add(pid);
  remember([{ pid, start: Date.now() }], Date.now());
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const snapshot = async () => {
    const seen = Date.now();
    const all = await listProcessesAsync();
    if (stopped || !state) return;
    if (all) remember(treeOf(process.pid, all, state.tree, QUICK_STARTED).filter(p => !p.uncertain), seen);
    timer = setTimeout(snapshot, 10_000);
  };
  timer = setTimeout(snapshot, 3_000);
  return () => {
    stopped = true;
    runners.delete(pid);
    clearTimeout(timer);
  };
}

/**
 * Stops Quick Mode's whole tree. Synchronous, so it works in signal and exit handlers. The state file is removed only
 * when the OS could be asked for its processes both times and nothing uncertain is left; otherwise it stays, so the
 * next run can list what is still running. If the OS cannot be asked, the runners are stopped by their known PIDs.
 */
export function stopAll(): ProcessInfo[] {
  if (!state) return [];
  const seen = Date.now();
  const all = listProcesses();
  if (!all) killRunners();
  const tree = all ? treeOf(process.pid, all, state.tree, QUICK_STARTED) : [];
  if (all) kill(tree, all);
  // Anything that a dying process started in the meantime (dead tree members still count as parents).
  const recorded = [...state.tree, ...tree.filter(p => !p.uncertain).map(p => ({ pid: p.pid, start: p.start, seen }))];
  const again = listProcesses();
  const rest = again ? treeOf(process.pid, again, recorded, QUICK_STARTED) : [];
  if (again) kill(rest, again);
  if (all && again && !rest.some(p => p.uncertain)) {
    try { fs.rmSync(stateFile(state.pid), { force: true }); } catch { /* ignore */ }
  } else {
    state.tree = recorded;
    writeState();
  }
  state = undefined;
  return tree;
}

export interface Leftover {
  run: number;
  started: number;
  processes: ProcessInfo[];
}

/** Processes left by Quick Mode runs that were killed hard. State files of dead runs with nothing left are removed. */
export function findLeftovers(): Leftover[] {
  let files: string[];
  try {
    files = fs.readdirSync(STATE_DIR).filter(f => /^\d+\.json$/.test(f));
  } catch {
    return [];
  }
  const dead = files.map(f => Number(f.slice(0, -5))).filter(pid => pid !== process.pid && !alive(pid));
  if (!dead.length) return [];
  const all = listProcesses();
  // Without a process list nothing can be checked: the state files stay for the next run.
  if (!all) return [];
  const out: Leftover[] = [];
  for (const pid of dead) {
    let s: State;
    try {
      s = JSON.parse(fs.readFileSync(stateFile(pid), 'utf8')) as State;
    } catch {
      fs.rmSync(stateFile(pid), { force: true });
      continue;
    }
    // The dead run's PID may belong to another process by now, so only its recorded tree (and descendants) counts.
    const processes = treeOf(undefined, all, s.tree ?? [], s.started);
    if (processes.length) out.push({ run: pid, started: s.started, processes });
    else fs.rmSync(stateFile(pid), { force: true });
  }
  return out;
}

/** Commands that stop the leftovers, for the user to run. Uncertain processes are left out: the user decides on those. */
export function stopCommands(processes: ProcessInfo[]): string[] {
  const sure = processes.filter(p => !p.uncertain);
  if (!sure.length) return [];
  return isWindows
    ? [`taskkill /F ${sure.map(p => `/PID ${p.pid}`).join(' ')}`]
    : [`kill -9 ${sure.map(p => p.pid).join(' ')}`];
}

/** Options for spawning the runner: on Linux/macOS its own process group, so a Ctrl+C in the terminal reaches only Quick Mode, which then stops the tree. */
export const spawnGroupOptions = isWindows ? { windowsHide: true } : { detached: true };
