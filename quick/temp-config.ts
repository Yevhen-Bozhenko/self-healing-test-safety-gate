/**
 * The temporary Playwright config Quick Mode runs with. It sits next to the project's own config, so every relative
 * path in that config still resolves, imports it unchanged and changes only: a proxy per worker slot, trust for the
 * proxy's own key, the reporters (Quick Mode's own; the project's too only with --keep-reporters), an output folder
 * under Quick Mode's, and no snapshot writes. Non-Chromium projects are left out (Quick Mode is Chromium only).
 */
import fs from 'node:fs';
import path from 'node:path';
import { alive } from './processes.js';

const NAMES = ['playwright.config.ts', 'playwright.config.js', 'playwright.config.mts', 'playwright.config.mjs', 'playwright.config.cts', 'playwright.config.cjs'];
export const TEMP_PREFIX = '.safety-gate-quick-';
const TEMP_PATTERN = /^\.safety-gate-quick-(\d+)\.config\.(ts|mts|cts|mjs)$/;

/** The project's config: the one given, or the first standard name in `dir`. */
export function findConfig(dir: string, given?: string): string | undefined {
  if (given) {
    const file = path.resolve(dir, given);
    return fs.existsSync(file) && fs.statSync(file).isFile() ? file : undefined;
  }
  return NAMES.map(n => path.join(dir, n)).find(f => fs.existsSync(f));
}

/** Removes temporary configs left by Quick Mode runs that were killed (their process no longer exists). */
export function removeStale(dir: string): string[] {
  const removed: string[] = [];
  for (const name of fs.readdirSync(dir)) {
    const match = TEMP_PATTERN.exec(name);
    if (!match || Number(match[1]) === process.pid || alive(Number(match[1]))) continue;
    fs.rmSync(path.join(dir, name), { force: true });
    removed.push(name);
  }
  return removed;
}

export function tempConfigPath(userConfig: string): string {
  const ext = path.extname(userConfig);
  // TypeScript configs are compiled by Playwright, so the same kind of file can import them; JavaScript ones are imported from .mjs.
  const tempExt = ext === '.ts' || ext === '.mts' || ext === '.cts' ? ext : '.mjs';
  return path.join(path.dirname(userConfig), `${TEMP_PREFIX}${process.pid}.config${tempExt}`);
}

export function writeTempConfig(userConfig: string): string {
  const file = tempConfigPath(userConfig);
  fs.writeFileSync(file, template(`./${path.basename(userConfig)}`), 'utf8');
  return file;
}

export const removeTempConfig = (file: string | undefined): void => {
  if (file) fs.rmSync(file, { force: true });
};

/**
 * The browser a project runs in, as Playwright decides it: project and top-level `use` are merged with the project
 * winning, and an explicit browserName wins over defaultBrowserType (which `devices[...]` sets). Kept as source text,
 * because it goes into the temporary config as is; quick.test.ts evaluates this same text.
 */
export const BROWSER_OF_SOURCE =
  "(use, top) => use?.browserName ?? top?.browserName ?? use?.defaultBrowserType ?? top?.defaultBrowserType ?? 'chromium'";

/** Plain JavaScript that is also valid TypeScript. The settings come from SAFETY_GATE_QUICK, set by the CLI. */
const template = (userConfig: string) => `// Safety Gate Quick Mode: temporary config. It is deleted when Quick Mode exits; if you see it afterwards, delete it.
// @ts-nocheck
import fs from 'node:fs';
import base from ${JSON.stringify(userConfig)};

const q = JSON.parse(process.env.SAFETY_GATE_QUICK || 'null');
if (!q) throw new Error('This file belongs to Safety Gate Quick Mode; run your own Playwright config instead.');
const inWorker = process.env.TEST_PARALLEL_INDEX !== undefined;
const slot = inWorker ? Number(process.env.TEST_PARALLEL_INDEX) : 0;
if (slot >= q.ports.length) {
  throw new Error('Safety Gate Quick Mode: worker slot ' + slot + ' has no proxy port (' + q.ports.length + ' ports). Run with fewer workers: -- --workers=' + q.ports.length);
}
const top = base.use ?? {};
const browserOf = ${BROWSER_OF_SOURCE};
const withProxy = use => {
  const launch = use && 'launchOptions' in use ? use.launchOptions : top.launchOptions;
  return {
    ...use,
    proxy: { server: 'http://127.0.0.1:' + q.ports[slot], bypass: '' },
    launchOptions: { ...launch, args: [...(launch?.args ?? []), '--ignore-certificate-errors-spki-list=' + q.spki] },
  };
};

let projects = base.projects;
const dropped = [];
if (projects?.length) {
  const chromium = projects.filter(p => browserOf(p.use, top) === 'chromium');
  const needed = new Set(chromium.map(p => p.name));
  for (let grew = true; grew;) {
    grew = false;
    for (const p of projects) if (needed.has(p.name)) for (const d of [...(p.dependencies ?? []), p.teardown].filter(Boolean)) if (!needed.has(d)) { needed.add(d); grew = true; }
  }
  for (const p of projects) if (!needed.has(p.name)) dropped.push(p.name);
  projects = projects.filter(p => needed.has(p.name)).map(p => ({ ...p, outputDir: q.outputDir, use: withProxy(p.use) }));
} else if (browserOf(undefined, top) !== 'chromium') {
  throw new Error('Safety Gate Quick Mode is Chromium only, and this config runs its tests only in ' + browserOf(undefined, top) + '. Add a Chromium project to try it.');
}
if (!inWorker && q.projectsFile) fs.writeFileSync(q.projectsFile, JSON.stringify({ dropped, kept: (projects ?? []).map(p => p.name) }));

// By default only Quick Mode's reporters run (list goes to Quick Mode's playwright.log), so the project's report files
// (HTML, JUnit, JSON, ...) are never written. With --keep-reporters the project's reporters run too.
const own = base.reporter === undefined ? [[process.env.CI ? 'dot' : 'list']] : typeof base.reporter === 'string' ? [[base.reporter]] : base.reporter;

export default {
  ...base,
  // Test artifacts (traces, screenshots, .last-run.json) go under Quick Mode's output folder, never test-results/.
  outputDir: q.outputDir,
  // A missing snapshot fails the test as before, but is not written into the project.
  updateSnapshots: 'none',
  use: withProxy(top),
  ...(projects ? { projects } : {}),
  reporter: [...(q.keepReporters ? own : [['list']]), [q.reporter, { file: q.events }]],
};
`;
