/** Quick Mode's report: Markdown for people, JSON for tools. It never contains ACCEPT. */
import type { Plan, Result } from './analysis.js';
import { QUICK_FAULTS } from './faults.js';
import type { TestRecord } from './run.js';

export interface QuickReport {
  tool: 'safety-gate-quick-mode';
  preview: true;
  config: string;
  warnings: string[];
  /** Projects of the config that Quick Mode did not run (not Chromium). Their tests have no result at all. */
  projectsNotRun: string[];
  baseline: {
    tests: number;
    passed: number;
    failed: string[];
    /** Marked test.fail() and failed as expected: a normal baseline, but no fault run can be scored for them. */
    expectedFailures: string[];
    skipped: number;
    seconds: number;
  };
  interception: { requests: number; jsonRequests: number; attributed: number; unattributed: number; endpoints: number };
  runs: { label: string; endpoint?: string; fault?: string; tests: number; delivered: number; seconds: number }[];
  skippedRuns: Plan['skipped'];
  /** Every (test, fault run) pair, NOT_EXERCISED included. */
  results: (Result & { title: string })[];
  unsupported: { rule: string; why: string }[];
  /** Seconds from start to the first finding printed (null: no finding). */
  firstFindingSeconds: number | null;
  totalSeconds: number;
}

export const UNSUPPORTED = [
  { rule: 'R2', why: 'skip and defect claims are checked against requirement probes, which an ordinary project does not have' },
  { rule: 'R3', why: 'protected checks and actions (oracle/checks.ts) record what a test observed; ordinary tests do not use them' },
  { rule: 'R6', why: "replaying a scenario's real defect needs a defective build of the app, which Quick Mode does not have" },
] as const;

const OUTCOME_ORDER = ['WEAKNESS_CANDIDATE', 'DETECTED', 'INCONCLUSIVE', 'NOT_EXERCISED'];
const label = (r: Result) => (r.outcome === 'DETECTED' ? `DETECTED (${r.kind})` : r.outcome);
const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
/** Weakness candidates first: they are what the user has to look at. */
export const byOutcome = <T extends Result>(results: readonly T[]): T[] =>
  [...results].sort((a, b) => OUTCOME_ORDER.indexOf(a.outcome) - OUTCOME_ORDER.indexOf(b.outcome));

export function counts(results: readonly Result[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of results) out[label(r)] = (out[label(r)] ?? 0) + 1;
  return out;
}

const SECTIONS: { outcome: Result['outcome']; heading: string; intro: string }[] = [
  { outcome: 'WEAKNESS_CANDIDATE', heading: 'Weakness candidates', intro: 'The changed answer reached the test and it still passed. Look at these first: each needs a person to judge whether the test should have noticed.' },
  { outcome: 'DETECTED', heading: 'Detected', intro: 'The changed answer reached the test and it failed (confirmed by a clean rerun).' },
  { outcome: 'INCONCLUSIVE', heading: 'Inconclusive', intro: 'Quick Mode cannot say whether the test noticed. The evidence says why.' },
];

export function toMarkdown(report: QuickReport): string {
  const lines: string[] = [];
  lines.push('# Safety Gate Quick Mode report (preview)', '');
  lines.push('> **Before you share this report:** it contains your app\'s host names and API paths. Check it before you post it');
  lines.push('> publicly, for example in a GitHub issue.', '');
  lines.push(`Config: \`${report.config}\``, '');
  lines.push('> Quick Mode is a screening run, not the Full Gate. It never returns ACCEPT. A WEAKNESS_CANDIDATE is a test to look at,');
  lines.push('> not a proven gap; a DETECTED test failed after its answer changed, which does not prove it checked the right requirement.', '');
  if (report.warnings.length) {
    lines.push('## Warnings', '');
    for (const w of report.warnings) lines.push(`- **${w}**`);
    lines.push('');
  }
  if (report.projectsNotRun.length) {
    lines.push('## Projects not run', '', `Quick Mode is Chromium only. These projects were left out of every run, so their tests have no result here (not NOT_EXERCISED, not anything else): ${report.projectsNotRun.map(p => `\`${p}\``).join(', ')}.`, '');
  }
  const c = counts(report.results);
  lines.push('## Summary', '');
  lines.push(`- Baseline: ${report.baseline.passed}/${report.baseline.tests} tests passed (${report.baseline.skipped} skipped${report.baseline.expectedFailures.length ? `, ${report.baseline.expectedFailures.length} failed as expected by test.fail()` : ''})`);
  lines.push(`- Intercepted: ${report.interception.requests} requests, ${report.interception.jsonRequests} JSON API answers on ${report.interception.endpoints} endpoints; ${report.interception.attributed} attributed to a test, ${report.interception.unattributed} unattributed`);
  lines.push(`- Fault runs: ${report.runs.filter(r => r.fault).length} done, ${report.skippedRuns.filter(s => s.reason === 'over --max-runs').length} skipped over --max-runs`);
  for (const k of Object.keys(c).sort((a, b) => OUTCOME_ORDER.indexOf(a.split(' ')[0]!) - OUTCOME_ORDER.indexOf(b.split(' ')[0]!) || a.localeCompare(b))) {
    lines.push(`- ${k}: ${c[k]}${k === 'NOT_EXERCISED' ? ' (test, fault run) pairs where, in the baseline, the test sent no request to that endpoint; listed one by one in report.json' : ''}`);
  }
  lines.push(`- First finding after: ${report.firstFindingSeconds === null ? '–' : `${report.firstFindingSeconds.toFixed(0)} s`}`);
  lines.push(`- Total time: ${report.totalSeconds.toFixed(0)} s`, '');

  for (const section of SECTIONS) {
    const rows = report.results.filter(r => r.outcome === section.outcome);
    if (!rows.length) continue;
    if (section.outcome === 'WEAKNESS_CANDIDATE') {
      const groups = groupWeakness(rows);
      lines.push(`## ${section.heading} (${rows.length} in ${plural(groups.length, 'group', 'groups')})`, '', `${section.intro} Grouped by fault and endpoint: one group is one cause. Each test's own evidence is in report.json.`, '');
      for (const g of groups) {
        lines.push(`### ${g.fault} on \`${g.endpoint}\`: ${plural(g.results.length, 'test', 'tests')} still passed`, '', `First change seen: ${firstChange(g).replace(/\n/g, ' ')}`, '');
        for (const r of g.results) lines.push(`- ${r.title.replace(/\n/g, ' ')}`);
        lines.push('');
      }
      continue;
    }
    lines.push(`## ${section.heading} (${rows.length})`, '', section.intro, '', '| Outcome | Test | Endpoint | Fault | Evidence |', '| --- | --- | --- | --- | --- |');
    for (const r of rows) lines.push(`| ${label(r)} | ${cell(r.title)} | \`${r.endpoint}\` | ${r.fault} | ${cell(r.detail)} |`);
    lines.push('');
  }
  if (report.baseline.failed.length) {
    lines.push('## Not judged', '', 'These tests did not pass the baseline run, so every fault result for them would be INCONCLUSIVE:', '');
    for (const t of report.baseline.failed) lines.push(`- ${t}`);
    lines.push('');
  }
  if (report.baseline.expectedFailures.length) {
    lines.push('## Not scored (marked test.fail)', '', 'These tests are marked `test.fail()` and failed in the baseline, as expected. A test that is meant to fail cannot show whether it notices a fault, so they are not rerun with faults:', '');
    for (const t of report.baseline.expectedFailures) lines.push(`- ${t}`);
    lines.push('');
  }
  if (report.skippedRuns.length) {
    lines.push('## Fault runs not done', '', '| Endpoint | Fault | Tests | Reason |', '| --- | --- | --- | --- |');
    for (const s of report.skippedRuns) lines.push(`| \`${s.endpoint}\` | ${s.fault} | ${s.tests.length} | ${s.reason} |`);
    lines.push('');
  }
  lines.push('## Unsupported checks', '', 'These Full Gate rules need oracle evidence that Quick Mode does not have. They are **not run and not counted as passed**:', '');
  for (const u of report.unsupported) lines.push(`- **${u.rule}**: ${u.why}`);
  lines.push('', 'R4 (stability) is partial: one baseline run, plus one clean rerun of each test whose outcome a fault changed (judged by the Full Gate\'s `judgeStability()`).');
  lines.push('R5 (fault challenge) is replaced by generic response faults; Quick Mode cannot tell which requirement a failure was about.', '');
  lines.push('## Faults', '');
  for (const [id, d] of Object.entries(QUICK_FAULTS)) lines.push(`- **${id}**: ${d}`);
  lines.push('', '## Runs', '', '| Run | Tests | Answers changed | Seconds |', '| --- | --- | --- | --- |');
  for (const r of report.runs) lines.push(`| ${r.label}${r.fault ? ` (\`${r.endpoint}\`, ${r.fault})` : ''} | ${r.tests} | ${r.fault ? r.delivered : '–'} | ${r.seconds.toFixed(1)} |`);
  lines.push('');
  return lines.join('\n');
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** One line per fault run, printed when it ends: its provisional counts (failures still wait for the clean rerun). */
export function progressLine(n: number, total: number, run: { endpoint: string; fault: string }, results: readonly Result[], seconds: number): string {
  const count = (o: Result['outcome']) => results.filter(r => r.outcome === o).length;
  return `  [${n}/${total}] ${run.fault} on ${run.endpoint}: ${plural(count('WEAKNESS_CANDIDATE'), 'weakness candidate', 'weakness candidates')}, ${count('DETECTED')} failed (to confirm), ${count('INCONCLUSIVE')} inconclusive (${seconds.toFixed(0)} s)`;
}

export interface WeaknessGroup<T extends Result> {
  fault: string;
  endpoint: string;
  results: T[];
}

/** Weakness candidates grouped by (fault, endpoint): one cause, one item. Largest groups first, then in run order. */
export function groupWeakness<T extends Result>(results: readonly T[]): WeaknessGroup<T>[] {
  const groups = new Map<string, WeaknessGroup<T>>();
  for (const r of results) {
    if (r.outcome !== 'WEAKNESS_CANDIDATE') continue;
    const k = `${r.fault}|${r.endpoint}`;
    let g = groups.get(k);
    if (!g) groups.set(k, (g = { fault: r.fault, endpoint: r.endpoint, results: [] }));
    g.results.push(r);
  }
  return [...groups.values()].sort((a, b) => b.results.length - a.results.length);
}

const groupHeading = (g: WeaknessGroup<Result>) => `${g.fault} on ${g.endpoint}: ${plural(g.results.length, 'test', 'tests')} still passed`;
/** The change the first test of a group saw; other tests in the group may have seen other values (see report.json). */
const firstChange = (g: WeaknessGroup<Result>) => g.results[0]!.detail.replace(/^passed although its answer changed: /, '');

/** One finding as printed while the runs go on. `pending`: a failure still waiting for its clean rerun. */
export function findingLine(r: Result & { title: string }, pending = false): string {
  const tag = pending ? 'FAILED (to confirm)' : label(r);
  return `  ${tag.padEnd(22)} ${r.title}\n  ${''.padEnd(22)} ${r.fault} on ${r.endpoint}: ${r.detail.slice(0, 140)}`;
}

export function terminalSummary(report: QuickReport, reportFile: string, changedByConfirm: readonly (Result & { title: string })[]): string {
  const out: string[] = ['', 'Safety Gate Quick Mode (preview): results', ''];
  for (const w of report.warnings) out.push(`  WARNING: ${w}`);
  if (report.warnings.length) out.push('');
  if (report.projectsNotRun.length) out.push(`  NOTICE: Chromium only. Not run, and not in the results: project(s) ${report.projectsNotRun.join(', ')}.`, '');
  const weak = report.results.filter(r => r.outcome === 'WEAKNESS_CANDIDATE');
  const groups = groupWeakness(weak);
  out.push(weak.length ? `  Weakness candidates (${weak.length} in ${plural(groups.length, 'group', 'groups')}), to look at first:` : '  No weakness candidates.');
  for (const g of groups) {
    out.push(`  ${groupHeading(g)} (first change seen: ${firstChange(g).slice(0, 120)})`);
    for (const r of g.results) out.push(`      ${r.title}`);
  }
  if (changedByConfirm.length) {
    out.push('', '  Failures that the clean rerun did not confirm (now INCONCLUSIVE):');
    for (const r of changedByConfirm) out.push(findingLine(r));
  }
  out.push('');
  const c = counts(report.results);
  out.push('  ' + Object.keys(c).sort().map(k => `${k}: ${c[k]}`).join(' · '));
  if (report.firstFindingSeconds !== null) out.push(`  First finding after ${report.firstFindingSeconds.toFixed(0)} s; total ${report.totalSeconds.toFixed(0)} s.`);
  out.push(`  Unsupported (not run, not counted as passed): ${report.unsupported.map(u => u.rule).join(', ')}. Quick Mode never returns ACCEPT.`);
  out.push(`  Every finding with its evidence: ${reportFile} (NOT_EXERCISED pairs one by one in report.json)`, '');
  return out.join('\n');
}

export const titleOf = (t: TestRecord | undefined, id: string) => (t ? `${t.project ? `[${t.project}] ` : ''}${t.file}:${t.line} › ${t.title}` : id);
