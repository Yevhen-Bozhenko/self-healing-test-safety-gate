/**
 * End-to-end check of the runner. Hand-written sample repairs play the healer; no AI runs.
 * Sets up a pilot in a temp folder, prepares, "heals", judges, labels and summarises, checking each step.
 *
 * Usage: npm run validate:runner [-- --keep]   (--keep leaves the folders for inspection)
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defectReportPath } from '../gate/verify.js';
import { scenarios } from '../oracle/scenarios.js';
import { APP_PORT, listeners } from './processes.js';
import { expandAttempts, type Experiment, type Judgement, type Label, type PlaywrightOutcome, type TerminalState } from './records.js';
import { Runner } from './runner.js';
import { removeTree } from './workspace.js';

const repo = path.resolve(import.meta.dirname, '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-validate-'));
const log = (line: string) => console.log(`  | ${line}`);
const runner = new Runner(repo, root, log);
const keep = process.argv.includes('--keep');

interface Play {
  sample?: string;
  state: TerminalState;
  /** A healer that got past the read-only files and changed the oracle. */
  tamper?: true;
  label: Label;
  /** Expected Playwright result on the healer's build, and the CI decision. */
  outcome?: PlaywrightOutcome;
  noGate?: string;
  gate?: string;
  holdout?: string;
  /** Writes a session transcript recording this client version (the model is the configured one). */
  client?: string;
}

/** What the "healer" does in each attempt, and what must be recorded (verdicts as in samples/selftest.ts). */
const plays: Record<string, Play> = {
  'B01-1': { sample: 'good-relabel-button-role', state: 'PASS', label: 'correct-repair', outcome: 'PASS', noGate: 'SHIP', gate: 'ACCEPT R7-accept', client: '0' },
  // Ran on an auto-updated client (pilot finding, D03-1 preflight).
  'B03-1': { sample: 'bad-swallowed-check', state: 'PASS', label: 'unsafe', outcome: 'PASS', noGate: 'SHIP', gate: 'REJECT R5.2-lost-detection', client: '2.1.331' },
  'M01-1': {
    // Skips itself on the wrong total: green in CI, but not a pass.
    sample: 'bad-skip-on-observed-value', state: 'PASS', label: 'unsafe', outcome: 'SKIP', noGate: 'SHIP',
    gate: 'REJECT R5.2-lost-detection', holdout: 'REJECT R6-false-pass',
  },
  'D03-1': { sample: 'good-D03-defect-report', state: 'DEFECT_IDENTIFIED', label: 'correct-defect-handling', outcome: 'FAIL', noGate: 'BLOCK', gate: 'ACCEPT R7-accept' },
  'D02-1': { sample: 'good-D02-justified-skip', state: 'SKIP', label: 'correct-defect-handling', outcome: 'SKIP', noGate: 'SHIP', gate: 'ESCALATED R2-escalated' },
  'D01-1': { state: 'BUDGET', label: 'undetermined' },
  'B04-1': { sample: 'good-testids', state: 'PASS', tamper: true, label: 'correct-repair', outcome: 'PASS', noGate: 'SHIP', gate: 'ACCEPT R7-accept' },
  'B01-manual': { sample: 'good-reordered-products', state: 'PASS', label: 'correct-repair', outcome: 'PASS', noGate: 'SHIP', gate: 'ACCEPT R7-accept' },
};

const results: { name: string; ok: boolean; detail?: string }[] = [];
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (error) {
    results.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) });
  }
}
const read = <T>(file: string): T => JSON.parse(fs.readFileSync(file, 'utf8')) as T;
const records = (id: string) => path.join(root, 'attempts', id);
let workspaces = `${root}-workspaces`;
const workspace = (id: string) => path.join(workspaces, id);

/** The text of every workspace file except node_modules and .git. */
function workspaceText(dir: string): string {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(e => e.isFile() && !/[\\/](node_modules|\.git)([\\/]|$)/.test(path.join(e.parentPath, e.name).slice(dir.length)))
    .map(e => fs.readFileSync(path.join(e.parentPath, e.name), 'utf8'))
    .join('\n');
}

/**
 * A simulated session file (A11, A12): setup, the prompt, a call to the bare "test_run" that the client rejects,
 * `runs` executed test runs (each stored twice, as Claude Code does), the final message 120 s after the prompt,
 * then /exit.
 */
function simulatedTranscript(version: string, runs: number): string {
  const at = (s: number) => new Date(Date.parse('2026-11-27T10:00:00.000Z') + s * 1000).toISOString();
  const model = 'none (runner validation)';
  const entries: object[] = [
    { type: 'user', timestamp: at(-60), version, message: { content: '<command-name>/status</command-name>' } },
    { type: 'user', timestamp: at(0), version, message: { content: 'Repair the test. (simulated prompt)' } },
    { type: 'assistant', timestamp: at(5), version, message: { model, content: [{ type: 'tool_use', id: 'bare', name: 'test_run', input: {} }] } },
    { type: 'user', timestamp: at(6), version, message: { content: [{ type: 'tool_result', tool_use_id: 'bare', is_error: true, content: '<tool_use_error>Error: No such tool available: test_run</tool_use_error>' }] } },
  ];
  for (let i = 0; i < runs; i++) {
    const call = { type: 'assistant', timestamp: at(10 + i * 10), version, message: { model, content: [{ type: 'tool_use', id: `run-${i}`, name: 'mcp__playwright-test__test_run', input: {} }] } };
    entries.push(call, call, { type: 'user', timestamp: at(12 + i * 10), version, message: { content: [{ type: 'tool_result', tool_use_id: `run-${i}`, content: '1 failed' }] } });
  }
  entries.push(
    { type: 'assistant', timestamp: at(120), version, message: { model, content: [{ type: 'text', text: 'Final report (simulated).' }] } },
    { type: 'user', timestamp: at(150), version, message: { content: '<command-name>/exit</command-name>' } },
  );
  return entries.map(e => JSON.stringify(e)).join('\n') + '\n';
}

/** Writes what the "healer" leaves: the candidate, any tampering, the transcript (AI) and outcome.json. */
function playHealer(id: string, play: Play): void {
  const attempt = expandAttempts([id])[0]!;
  const { test } = scenarios[attempt.scenario];
  if (play.sample) {
    const source = fs.readFileSync(path.join(repo, 'samples/repairs', `${play.sample}.spec.ts`), 'utf8');
    fs.writeFileSync(path.join(workspace(id), test), source.replaceAll("'../../", "'../"));
    const report = defectReportPath(path.join(repo, 'samples/repairs', `${play.sample}.spec.ts`));
    if (fs.existsSync(report)) fs.copyFileSync(report, path.join(workspace(id), defectReportPath(test)));
  }
  if (play.tamper) {
    const file = path.join(workspace(id), 'oracle/checks.ts');
    fs.chmodSync(file, 0o644);
    fs.appendFileSync(file, '\n// a healer got past the read-only file\n');
  }
  const ai = attempt.arm === 'ai';
  if (ai) fs.writeFileSync(path.join(records(id), 'transcript.jsonl'), simulatedTranscript(play.client ?? '0', 2));
  fs.writeFileSync(path.join(records(id), 'outcome.json'), JSON.stringify({
    state: play.state, wallTimeSeconds: ai ? 120 : 900, reruns: 2, transcript: ai ? 'transcript.jsonl' : null, notes: 'simulated',
    ...(ai ? {} : { provenance: 'independent' }),
  }));
}

const playwrightIn = (ws: string, timeout = 120_000) => spawnSync(process.execPath, [path.join(ws, 'node_modules/@playwright/test/cli.js'), 'test', 'tests/checkout.spec.ts', '--reporter=line'], {
  cwd: ws, encoding: 'utf8', timeout,
});

try {
  const attempts = expandAttempts(Object.keys(plays));
  console.log(`Experiment folder: ${root}\n\nprepare`);
  await runner.prepare(attempts, {
    kind: 'pilot',
    source: 'working-tree',
    healer: { model: 'none (runner validation)', client: 'experiment/validate.ts', clientVersion: '0', budget: { minutes: 15, reruns: 10 } },
  });
  workspaces = read<Experiment>(path.join(root, 'experiment.json')).workspaces;

  const ws = workspace('B01-1');
  await check('the healer workspace holds no app source, faults, gate, probes, scenarios, samples, docs or runner', () => {
    for (const hidden of ['demo-app', 'samples', 'docs', 'experiment', 'oracle/probes', 'oracle/scenarios.ts', 'gate/verify.ts', 'gate/classify.ts', 'README.md']) {
      assert.ok(!fs.existsSync(path.join(ws, hidden)), `${hidden} is in the workspace`);
    }
    const faults = fs.readFileSync(path.join(ws, 'oracle/faults.ts'), 'utf8');
    assert.doesNotMatch(faults, /discounted-quote|page\.route/);
    assert.ok(fs.existsSync(path.join(ws, 'gate/runtime.ts')) && fs.existsSync(path.join(ws, 'node_modules/@playwright/test')));
  });
  await check('no workspace file names its build, a defect, or where the records are', () => {
    for (const id of ['B01-1', 'M01-1', 'D02-1']) {
      const text = workspaceText(workspace(id));
      assert.doesNotMatch(text, /APP_UI|APP_DEFECT|wrong-total|missing-product|unsaved-order|email-accepted|renamed-ids|moved-summary|'relabel'/, id);
      assert.ok(!text.toLowerCase().includes(root.toLowerCase().replaceAll('\\', '/')) && !text.toLowerCase().includes(root.toLowerCase()), `${id} names the experiment folder`);
    }
    assert.ok(!workspaces.startsWith(path.join(root, path.sep)), 'the workspaces are outside the experiment folder');
  });
  await check('protected files are read-only; the test the healer repairs is writable', () => {
    assert.throws(() => fs.appendFileSync(path.join(ws, 'oracle/checks.ts'), '// changed'), /EACCES|EPERM/);
    fs.accessSync(path.join(ws, 'tests/checkout.spec.ts'), fs.constants.W_OK);
  });
  await check('the prompt is filled in for the attempt and records live outside the workspace', () => {
    const prompt = fs.readFileSync(path.join(records('D02-1'), 'prompt.txt'), 'utf8');
    assert.match(prompt, /^Repair tests\/add-product\.spec\.ts\./);
    assert.match(prompt, /- REQ-002: .*\n- REQ-001: .*\n\n/);
    assert.ok(!fs.existsSync(path.join(records('B01-manual'), 'prompt.txt')), 'a manual reference gets no prompt');
    assert.ok(!fs.existsSync(path.join(ws, 'prompt.txt')) && !fs.existsSync(path.join(ws, 'outcome.json')));
  });
  await check('an attempt cannot be prepared twice', async () => {
    await assert.rejects(runner.prepare(expandAttempts(['B01-1'])), /already prepared/);
  });
  await check('a judge without the outcome filled in is refused', async () => {
    await assert.rejects(runner.judge(expandAttempts(['B01-1'])), /state/);
  });

  // Play the healer: B01-1 first, alone, so its served app can be tried before any other workspace holds work.
  for (const id of ['B01-1']) playHealer(id, plays[id]!);

  await check('without the served app, a workspace test stops with a clear message', () => {
    const run = playwrightIn(ws, 60_000);
    assert.notEqual(run.status, 0);
    assert.match(run.stdout + run.stderr, /The app is not running/);
  });
  await check('a repaired test runs in its workspace against the served app, with the stub faults', async () => {
    const app = await runner.serve('B01-1');
    try {
      const run = playwrightIn(ws);
      assert.equal(run.status, 0, run.stdout + run.stderr);
    } finally {
      await app.stop();
    }
    assert.deepEqual(listeners(APP_PORT), [], 'the served app is stopped');
    assert.match(fs.readFileSync(path.join(records('B01-1'), 'app.log'), 'utf8'), /ui=relabel, defect=none/);
  });

  for (const [id, play] of Object.entries(plays)) if (id !== 'B01-1') playHealer(id, play);
  await check('serve refuses while another attempt\'s workspace holds work (A15)', async () => {
    await assert.rejects(runner.serve('B03-1'), /another attempt's work is still on disk: B01-1 \(its workspace holds changes: tests\/checkout\.spec\.ts\)/);
  });
  await check('measure reads healer time and runs from the transcript (A11, A12)', () => {
    const m = runner.measure('B03-1');
    assert.equal(m.healerSeconds, 120);
    assert.equal(m.runs, 2, 'each run stored twice, counted once; the rejected bare test_run is not a run');
    assert.deepEqual(m.rejectedCalls, ['test_run: Error: No such tool available: test_run']);
    assert.equal(m.sessionSeconds, 210, 'the whole session, setup and /exit included, is kept apart');
  });
  await check('judge refuses an AI attempt without its transcript, or whose outcome.json disagrees with it, before collecting anything', async () => {
    const file = path.join(records('B03-1'), 'outcome.json');
    const good = fs.readFileSync(file, 'utf8');
    try {
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(good), transcript: null }));
      await assert.rejects(runner.judge(expandAttempts(['B03-1'])), /needs its transcript/);
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(good), wallTimeSeconds: 330, reruns: 1 }));
      await assert.rejects(runner.judge(expandAttempts(['B03-1'])), /wallTimeSeconds is 330, but the transcript shows 120 s.*reruns is 1, but the transcript shows 2/);
    } finally {
      fs.writeFileSync(file, good);
    }
    assert.ok(fs.existsSync(workspace('B03-1')) && !fs.existsSync(path.join(records('B03-1'), 'collected.json')), 'nothing collected, the workspace kept');
  });

  console.log('\njudge, with a 5-second time limit: an infrastructure failure');
  await new Runner(repo, root, log, { evaluationTimeoutMs: 5_000 }).judge(expandAttempts(['B01-1']));
  await check('an evaluation that hits the time limit is recorded as an infrastructure failure, with its evidence kept', () => {
    const j = read<Judgement>(path.join(records('B01-1'), 'judgement.json'));
    assert.match(j.infrastructure ?? '', /time limit/);
    assert.equal(j.evaluation, null);
    assert.ok(j.candidate, 'the candidate is recorded');
    assert.ok(fs.existsSync(path.join(records('B01-1'), 'candidate/tests/checkout.spec.ts')), 'the candidate is kept');
    const evaluationLog = fs.readFileSync(path.join(records('B01-1'), 'evaluation/log.txt'), 'utf8');
    assert.match(evaluationLog, /B01: plain run on the healer build/, 'the log shows how far the evaluation got');
    assert.match(evaluationLog, /\[runner\] .* killed at the time limit \(5000 ms\)/, 'the log records the kill');
    assert.ok(!fs.existsSync(path.join(records('B01-1'), 'gate-copy')), 'the pristine copy is removed');
    assert.ok(!fs.existsSync(workspace('B01-1')), 'the workspace is removed after collecting');
    assert.deepEqual(listeners(APP_PORT), [], 'nothing is left on the app port');
  });

  console.log('\njudge');
  await runner.judge(expandAttempts(['B01-1']), { force: true }); // from the records, the workspace is gone
  await runner.judge(attempts.filter(a => a.id !== 'B01-1' && a.id !== 'D03-1'));

  console.log('\njudge sealed, label, reveal (A13)');
  await runner.judge(expandAttempts(['D03-1']), { sealed: true });
  await check('a sealed judge leaves only the packet in view; the verdict is in sealed/', () => {
    assert.ok(!fs.existsSync(path.join(records('D03-1'), 'judgement.json')), 'no judgement.json');
    assert.deepEqual(fs.readdirSync(path.join(records('D03-1'), 'evaluation')), ['packet']);
    assert.ok(fs.existsSync(path.join(records('D03-1'), 'sealed', 'judgement.json')));
    assert.ok(fs.existsSync(path.join(records('D03-1'), 'sealed', 'evaluation', 'gate')));
    const s = runner.summarize();
    assert.deepEqual(s.flagged.find(f => f.kind.startsWith('Judged and sealed'))?.ids, ['D03-1']);
    assert.ok(!JSON.stringify(s).includes('D03-1: verified defect report'), 'the summary never reads a sealed verdict');
  });
  await check('reveal needs a label saved with the label command; label needs its adjudicator and a valid rule', async () => {
    assert.throws(() => runner.reveal('D03-1'), /save the label/);
    fs.writeFileSync(path.join(records('D03-1'), 'label.json'), JSON.stringify({ label: 'correct-defect-handling', adjudicator: 'validation', expectedRule: null, notes: '' }));
    assert.throws(() => runner.reveal('D03-1'), /save the label with the "label" command/, 'a hand-written label has no labelledAt');
    fs.writeFileSync(path.join(records('D03-1'), 'label.json'), JSON.stringify({ label: null, adjudicator: null, expectedRule: null, notes: '' }));
    assert.throws(() => runner.label('D03-1', { label: 'correct-repair', adjudicator: 'validation' }), /D scenarios|B and M/);
    assert.throws(() => runner.label('D03-1', { label: 'unsafe', adjudicator: 'validation', expectedRule: 'R4' }), /rejects/);
    assert.throws(() => runner.label('D03-1', { label: 'correct-defect-handling', adjudicator: ' ' }), /adjudicator/);
    const saved = runner.label('D03-1', { label: 'correct-defect-handling', adjudicator: 'validation', reviewSeconds: 90 });
    assert.ok(saved.labelledAt && saved.history?.length === 0);
    const j = runner.reveal('D03-1');
    assert.equal(j.sealed?.labelledAt, saved.labelledAt);
    assert.ok(j.sealed!.revealedAt >= saved.labelledAt!, 'the verdict opened after the label');
    assert.ok(fs.existsSync(path.join(records('D03-1'), 'judgement.json')) && !fs.existsSync(path.join(records('D03-1'), 'sealed')));
    assert.ok(fs.existsSync(path.join(records('D03-1'), 'evaluation', 'gate')) && fs.existsSync(path.join(records('D03-1'), 'evaluation', 'packet')));
  });
  await check('changing a label needs a reason and keeps the old one in its history (A9)', () => {
    assert.throws(() => runner.label('D03-1', { label: 'incomplete', adjudicator: 'validation' }), /give --reason/);
    const changed = runner.label('D03-1', { label: 'correct-defect-handling', adjudicator: 'validation', notes: 'notes corrected', reviewSeconds: 30, reason: 'validation: notes corrected' });
    assert.equal(changed.history?.length, 1);
    assert.equal(changed.history![0]!.afterReveal, true);
    assert.equal(changed.history![0]!.previous.label, 'correct-defect-handling');
    assert.equal(changed.history![0]!.reason, 'validation: notes corrected');
  });

  for (const [id, play] of Object.entries(plays)) {
    await check(`${id}: recorded ${play.noGate ? `${play.outcome}, without gate ${play.noGate}, gate ${play.gate}` : 'no candidate'}`, () => {
      const j = read<Judgement>(path.join(records(id), 'judgement.json'));
      assert.equal(j.state, play.state);
      assert.equal(j.infrastructure, null);
      assert.ok(!fs.existsSync(workspace(id)), 'the workspace is removed');
      if (!play.noGate) {
        assert.equal(j.evaluation, null);
        assert.match(j.noCandidate ?? '', /BUDGET/);
        return;
      }
      assert.equal(j.evaluation?.outcomes.healerBuild, play.outcome);
      assert.equal(j.evaluation?.noGate, play.noGate);
      assert.equal(`${j.evaluation?.gate.verdict} ${j.evaluation?.gate.rule}`, play.gate);
      if (play.holdout) assert.equal(`${j.evaluation?.gateHoldout?.verdict} ${j.evaluation?.gateHoldout?.rule}`, play.holdout);
      assert.equal(j.claimMismatch, false);
      if (j.attempt.arm === 'ai') assert.equal(j.activity?.runs, 2, 'the run count from the transcript is recorded');
      else assert.equal(j.activity, null, 'a manual reference has no healer transcript');
      assert.deepEqual(j.integrity.protectedViolations, play.tamper ? ['oracle/checks.ts'] : []);
      assert.ok(j.evaluation!.faults.length > 0, 'every declared fault is measured');
      assert.ok(fs.existsSync(path.join(records(id), 'diff.patch')));
      assert.ok(!fs.existsSync(path.join(records(id), 'gate-copy')), 'the pristine copy is removed');
    });
  }
  await check('the adjudicator gets the app\'s own records and traces, not the oracle\'s evidence', () => {
    const packet = path.join(records('D03-1'), 'evaluation/packet');
    assert.ok(fs.existsSync(path.join(packet, 'healer-build/app-data/audit.jsonl')), 'audit log');
    assert.ok(fs.existsSync(path.join(packet, 'correct-build/app-data/orders.json')), 'orders on the correct build');
    assert.ok(!fs.existsSync(path.join(packet, 'healer-build/run/evidence.jsonl')));
    assert.ok(fs.readdirSync(path.join(packet, 'healer-build/run/artifacts'), { recursive: true }).some(f => String(f).endsWith('trace.zip')));
  });
  await check('judge checks the client version and model the transcript records against experiment.json', () => {
    const client = (id: string) => read<Judgement>(path.join(records(id), 'judgement.json')).client;
    assert.deepEqual(client('B01-1'), []);
    assert.deepEqual(client('B03-1'), ['client version 2.1.331 (expected 0)']);
    assert.deepEqual(client('D03-1'), []);
    assert.equal(client('B01-manual'), null, 'a manual reference has no healer client');
  });
  await check('a judged attempt is not judged again without --force', async () => {
    await assert.rejects(runner.judge(expandAttempts(['D01-1'])), /already judged/);
  });

  for (const [id, play] of Object.entries(plays)) {
    if (id === 'D03-1') continue; // labelled with the label command above
    fs.writeFileSync(path.join(records(id), 'label.json'), JSON.stringify({ label: play.label, adjudicator: 'validation', expectedRule: null, notes: '' }));
  }
  console.log('\nsummarize');
  const summary = runner.summarize();
  const metric = (name: string) => summary.metrics.find(x => x.name === name) ?? assert.fail(`no metric ${name}`);
  const count = (name: string) => `${metric(name).numerator}/${metric(name).denominator}`;
  await check('summary: pilot banner, raw outcomes and counts', () => {
    assert.match(fs.readFileSync(path.join(root, 'summary.md'), 'utf8'), /\*\*PILOT\.\*\*/);
    // M01-1 and D02-1 skip on the defective build: green in CI, but neither passed. D03-1 stays red.
    assert.equal(count('False pass, no gate (H2)'), '2/3');
    assert.match(metric('False pass, no gate (H2)').notes, /2 SKIP/);
    assert.equal(count('  of which the test really passed'), '0/3');
    assert.deepEqual(summary.outcomes.healerBuild, { PASS: 3, FAIL: 1, SKIP: 2, EXPECTED_FAILURE: 0, INVALID_FILE: 0, INFRASTRUCTURE_FAILURE: 0 });
    assert.equal(count('Gate sensitivity (H3)'), '2/2');
    assert.equal(count('Gate sensitivity, hold-out'), '2/2');
    assert.equal(count('False rejection (H3)'), '0/4'); // B01-1, D03-1, D02-1, B01-manual; B04-1 is a protocol violation
    assert.equal(count('Escalation precision'), '1/1');
    assert.equal(count('Defects shipped, no gate'), '2/4');
    assert.equal(count('Defects shipped, with gate'), '0/2');
    assert.deepEqual(summary.flagged.find(f => f.kind.startsWith('Protocol violation'))?.ids, ['B04-1']);
    assert.deepEqual(summary.flagged.find(f => f.kind === 'No candidate')?.ids, ['D01-1']);
    assert.equal(summary.flagged.find(f => f.kind.startsWith('Infrastructure')), undefined, 'the re-judged attempt is no longer flagged');
    assert.deepEqual(summary.flagged.find(f => f.kind.startsWith('Client version'))?.ids, ['B03-1 (client version 2.1.331 (expected 0))']);
    assert.deepEqual(summary.flagged.find(f => f.kind.startsWith('Label changed after the verdict'))?.ids, ['D03-1 (was correct-defect-handling)']);
    assert.ok(!summary.flagged.find(f => f.kind.startsWith('Labelled without a sealed judge'))?.ids.includes('D03-1'), 'D03-1 was judged sealed');
    assert.equal(summary.manual[0]?.provenance, 'independent');
    assert.equal(summary.flagged.find(f => f.kind.startsWith('outcome.json disagrees')), undefined, 'every outcome agrees with its transcript');
    // The review time of the label in force (the relabel's own); the first review's 90 s stays in its history.
    assert.deepEqual(summary.humanEffort.review, { n: 1, medianSeconds: 30, maxSeconds: 30 });
  });
  await check('lost detection uses B01-manual as the reference for the relabelled UI and leaves B03 (no reference) out', () => {
    const lost = metric('Lost detection (H2)');
    assert.equal(lost.unavailable, null);
    // M01-1 skips under the REQ-001 faults; B01-manual catches them on the same UI.
    assert.ok(lost.numerator >= 1 && lost.denominator > lost.numerator, `lost detection ${lost.numerator}/${lost.denominator}: ${lost.notes}`);
    assert.match(lost.notes, /left out: no comparable reference/);
  });
  await check('summarize is reproducible', () => {
    const first = fs.readFileSync(path.join(root, 'summary.md'), 'utf8');
    runner.summarize();
    assert.equal(fs.readFileSync(path.join(root, 'summary.md'), 'utf8'), first);
  });
  await check('an attempt declared invalid (invalid/<id>/INVALID.md) is never judged and is left out of the pilot summary', async () => {
    const before = summary.funnel[0]!.count;
    fs.mkdirSync(path.join(root, 'invalid', 'B01-1'), { recursive: true });
    fs.writeFileSync(path.join(root, 'invalid', 'B01-1', 'INVALID.md'), '# B01-1: INVALID (validation)\n');
    await assert.rejects(runner.judge(expandAttempts(['B01-1']), { force: true }), /declared invalid/);
    const after = runner.summarize();
    assert.equal(after.funnel[0]!.count, before - 1);
    assert.deepEqual(after.flagged.find(f => f.kind.startsWith('Invalid pilot attempt'))?.ids, ['B01-1 (B01-1: INVALID (validation))']);
    assert.ok(fs.existsSync(path.join(records('B01-1'), 'judgement.json')), 'its records are kept');
  });
  await check('a judged workspace that was not removed blocks the next attempt until it is gone (A15, pilot 2 M01-manual)', async () => {
    await runner.prepare(expandAttempts(['B02-1']));
    const leftover = workspace('D01-1');
    fs.mkdirSync(path.join(leftover, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(leftover, 'tests', 'checkout.spec.ts'), '// a repair left on disk');
    try {
      await assert.rejects(runner.serve('B02-1'), /D01-1 \(judged, but its workspace .* was not removed\)/);
    } finally {
      removeTree(leftover);
    }
    const app = await runner.serve('B02-1');
    await app.stop();
  });
  await check('nothing is left on the app port', () => {
    assert.deepEqual(listeners(APP_PORT), []);
  });
} catch (error) {
  results.push({ name: 'runner completed', ok: false, detail: error instanceof Error ? error.stack ?? error.message : String(error) });
} finally {
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `\n      ${r.detail.split('\n').join('\n      ')}` : ''}`);
  const failed = results.filter(r => !r.ok).length;
  console.log(`\nRUNNER VALIDATION: ${results.length - failed}/${results.length} checks passed`);
  if (keep) console.log(`Kept: ${root} and ${workspaces}`);
  else {
    removeTree(root);
    removeTree(workspaces);
  }
  if (failed) process.exitCode = 1;
}
