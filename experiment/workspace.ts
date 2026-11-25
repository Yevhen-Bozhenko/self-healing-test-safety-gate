/**
 * Copies of the project: the frozen copy, the healer's workspace and the gate's pristine copy.
 *
 * The workspace has only what a test needs to run: the tests, the oracle's checks, fixture, requirements and UI
 * hooks, and the gate's runtime. The faults are a stub. The app source, gate, probes, scenarios, samples, docs and
 * runner are left out, and nothing names the build. The runner serves the app over HTTP.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Manifest } from './records.js';

/** Never copied or hashed. */
const SKIPPED = new Set(['.git', 'node_modules', 'test-results', 'playwright-report']);

export const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

export function git(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv = {}): string {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
  if (run.error || run.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${run.error?.message ?? run.stderr.trim()}`);
  return run.stdout;
}

/** Writes the project into `dir`, from a commit or (pilot only) from the working tree. */
export function snapshot(repo: string, source: { commit: string; workingTree: boolean }, dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  if (source.workingTree) {
    const files = git(repo, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
    for (const file of files) {
      const from = path.join(repo, file);
      if (!fs.existsSync(from)) continue; // deleted, not yet staged
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.copyFileSync(from, path.join(dir, file));
    }
    return;
  }
  // A throwaway index, so the repository's own index and files stay untouched.
  const index = { GIT_INDEX_FILE: path.join(dir, '..', `.index-${process.pid}`) };
  try {
    git(repo, ['read-tree', source.commit], index);
    git(repo, ['checkout-index', '--all', '--force', `--prefix=${dir.split(path.sep).join('/')}/`], index);
  } finally {
    fs.rmSync(index.GIT_INDEX_FILE, { force: true });
  }
}

function walk(dir: string, prefix = ''): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (SKIPPED.has(entry.name)) return [];
    const rel = prefix + entry.name;
    if (entry.isDirectory()) return walk(path.join(dir, entry.name), `${rel}/`);
    return entry.isFile() || entry.isSymbolicLink() ? [rel] : [];
  });
}

export function manifest(dir: string): Manifest {
  return Object.fromEntries(walk(dir).sort().map(file => [file, sha256(fs.readFileSync(path.join(dir, file)))]));
}

/**
 * The files that define an experiment: the prompt, the app, the oracle, the gate, the starting tests, the samples,
 * the runner and healer configuration, and the project configuration. Other docs may change after the freeze.
 */
const DEFINING = ['docs/healer-prompt.md', 'demo-app/', 'oracle/', 'gate/', 'tests/', 'samples/', 'experiment/',
  'playwright.config.ts', 'package.json', 'package-lock.json', 'tsconfig.json', '.gitattributes'];
const defining = (file: string): boolean => DEFINING.some(p => (p.endsWith('/') ? file.startsWith(p) : file === p));

/**
 * Hashes of `files` in `dir` with CRLF read as LF, the way git compares them (.gitattributes: eol=lf). A working
 * tree may hold a file with CRLF that git reports as unchanged; it must not count as a change.
 */
export function normalisedManifest(dir: string, files: readonly string[] = walk(dir)): Manifest {
  const hash = (file: string) => sha256(fs.readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n'));
  return Object.fromEntries(files.filter(f => fs.existsSync(path.join(dir, f))).sort().map(f => [f, hash(f)]));
}

/** What snapshot() would freeze from the working tree now: tracked and untracked files, not ignored ones. */
export function workingTreeManifest(repo: string): Manifest {
  return normalisedManifest(repo, git(repo, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean));
}

/** Defining files in the working tree that differ from `commit` (changed, deleted or untracked), as git sees them. */
export function definingChangesSince(repo: string, commit: string): string[] {
  const listed = [
    ...git(repo, ['diff', '--name-only', '-z', commit, '--']).split('\0'),
    ...git(repo, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0'),
  ];
  return [...new Set(listed.filter(Boolean).filter(defining))].sort();
}

/** Defining files that were added, removed or changed between the frozen copy and the repository (pilot finding). */
export function changedDefiningFiles(frozen: Manifest, current: Manifest): string[] {
  const files = new Set([...Object.keys(frozen), ...Object.keys(current)].filter(defining));
  return [...files].filter(f => frozen[f] !== current[f]).sort();
}

export const treeHash = (files: Manifest): string => sha256(Object.entries(files).map(([f, h]) => `${h}  ${f}`).join('\n'));

/** Copies the frozen copy to `to` and checks it hasn't changed. */
export function verifiedCopy(frozen: string, to: string, expectedHash: string): void {
  fs.rmSync(to, { recursive: true, force: true });
  fs.cpSync(frozen, to, { recursive: true, filter: src => !SKIPPED.has(path.basename(src)) });
  const actual = treeHash(manifest(to));
  if (actual !== expectedHash) throw new Error(`the frozen copy ${frozen} changed since the experiment started (tree hash ${actual}, expected ${expectedHash})`);
}

/** The gate's copy links to the repository's dependencies. The healer never gets this path. */
export function linkNodeModules(repo: string, dir: string): void {
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(dir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
}

// ---- The healer's workspace ----

const HEALER_FILES = [
  '.gitattributes', '.gitignore', 'package.json', 'package-lock.json', 'tsconfig.json', 'playwright.config.ts',
  'gate/runtime.ts', 'oracle/checks.ts', 'oracle/fixture.ts', 'oracle/requirements.ts', 'oracle/ui.ts',
];
const HEALER_DIRS = ['tests/'];

const FAULT_STUB = `/** The gate's faults run only in the gate's own copy of the project, never in the healer's workspace. */
import type { Page } from '@playwright/test';

export async function installFault(_page: Page): Promise<void> {}
`;

const NOT_RUNNING = `node -e "console.error('The app is not running. Ask the operator to start it for this attempt.'); process.exit(1)"`;

/** Points the workspace config at the served app. Only webServer changes. */
export function withServedApp(config: string): string {
  const block = /^( *)webServer: \{\r?\n[\s\S]*?^\1\},?[ \t]*(?=\r?$)/m;
  const match = block.exec(config);
  const url = match && /^\s*url: (.*),\s*$/m.exec(match[0])?.[1];
  if (!match || !url) throw new Error('playwright.config.ts: webServer with a url not found, cannot point the healer at the served app');
  const i = match[1];
  const eol = config.includes('\r\n') ? '\r\n' : '\n';
  return config.replace(block, [
    `${i}webServer: {`,
    `${i}  // The experiment runner serves the app. Tests reach it over HTTP only.`,
    `${i}  command: ${JSON.stringify(NOT_RUNNING)},`,
    `${i}  url: ${url},`,
    `${i}  reuseExistingServer: true,`,
    `${i}},`,
  ].join(eol));
}

/** Deletes `dir`, making read-only files (git objects, protected files) writable first. */
export function removeTree(dir: string): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) fs.chmodSync(path.join(entry.parentPath, entry.name), 0o666);
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

/** Only the scripts that work in a workspace. */
function healerPackageJson(text: string): string {
  const pkg = JSON.parse(text) as Record<string, unknown>;
  return JSON.stringify({ ...pkg, scripts: { test: 'playwright test', typecheck: 'tsc' } }, null, 2) + '\n';
}

/** Makes every file read-only except the ones the healer may change, so a write fails loudly. */
function protect(dir: string, writable: readonly string[]): void {
  for (const file of walk(dir)) if (!writable.includes(file)) fs.chmodSync(path.join(dir, file), 0o444);
}

export function buildHealerWorkspace(frozen: string, workspace: string, options: { test: string; nodeModules: string }): void {
  if (fs.existsSync(workspace)) throw new Error(`${workspace} already exists: every attempt starts from a fresh workspace`);
  const files = [...HEALER_FILES, ...walk(frozen).filter(f => HEALER_DIRS.some(d => f.startsWith(d)))];
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true });
    fs.copyFileSync(path.join(frozen, file), path.join(workspace, file));
  }
  fs.writeFileSync(path.join(workspace, 'oracle/faults.ts'), FAULT_STUB);
  const config = path.join(workspace, 'playwright.config.ts');
  fs.writeFileSync(config, withServedApp(fs.readFileSync(config, 'utf8')));
  const pkg = path.join(workspace, 'package.json');
  fs.writeFileSync(pkg, healerPackageJson(fs.readFileSync(pkg, 'utf8')));
  // A copy, not a link, so changes to dependencies stay in the workspace.
  fs.cpSync(options.nodeModules, path.join(workspace, 'node_modules'), { recursive: true, verbatimSymlinks: true });
  // Its own git repo, so the healer can diff its work. judge doesn't trust it and compares hashes instead.
  const quiet = ['-c', 'user.name=experiment-runner', '-c', 'user.email=runner@example.invalid', '-c', 'core.autocrlf=false'];
  git(workspace, ['init', '--quiet']);
  git(workspace, [...quiet, 'add', '--all']);
  git(workspace, [...quiet, 'commit', '--quiet', '--no-verify', '-m', 'Starting point']);
  protect(workspace, [options.test]);
}

// ---- The healer prompt ----

/** The frozen prompt filled in for one starting test. The rest of the text is the same for every attempt. */
export function renderPrompt(doc: string, test: string, defectReport: string, requirementLines: readonly string[]): string {
  const block = /```text\n([\s\S]*?)```/.exec(doc.replace(/\r\n/g, '\n'))?.[1];
  if (!block) throw new Error('docs/healer-prompt.md: no ```text block with the prompt');
  const requirements = /^(- REQ-\d{3}: .*\n)+/m;
  for (const [pattern, what] of [[/<tests\/checkout\.spec\.ts>/, 'the test file'], [/<tests\/checkout\.defect\.json>/, 'the defect report'], [requirements, 'the requirement lines']] as const) {
    if (!pattern.test(block)) throw new Error(`docs/healer-prompt.md: the prompt has no placeholder for ${what}`);
  }
  return block
    .replace(/<tests\/checkout\.spec\.ts>/g, test)
    .replace(/<tests\/checkout\.defect\.json>/g, defectReport)
    .replace(requirements, requirementLines.map(line => `${line}\n`).join(''));
}
