/**
 * The experiment runner. Each experiment has its own folder outside the repository:
 *
 *   experiment.json      frozen settings: commit, tree hash, prompt hash, healer config, versions
 *   frozen/              the project at that commit; every copy is checked against it
 *   baseline.json        what each starting test catches before any repair
 *   attempts/<id>/       records the healer never sees:
 *     prepared.json, prompt.txt, outcome.json (filled in by hand), app.log
 *     collected.json, candidate/, diff.patch   copied from the workspace by judge
 *     evaluation/packet/                       for the adjudicator, who answers in label.json
 *     evaluation/gate*, judgement.json         the gate's verdicts: open only after labelling
 *   summary.json, summary.md
 *
 * Workspaces live in a separate folder (default "<experiment folder>-workspaces"), from prepare until judge.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { requirementsOf } from '../gate/classify.js';
import { defectReportPath } from '../gate/verify.js';
import { contracts, requirements, type RequirementId } from '../oracle/requirements.js';
import { gateCase, scenarios, startingTests, type StartingTest } from '../oracle/scenarios.js';
import { assertAppPortFree, cleanEnv, runNode, serveApp, type ServedApp } from './processes.js';
import {
  clientProblems, integrity, LABEL_TEMPLATE, OUTCOME_TEMPLATE, readLabel, readOutcome, transcriptClient, transcriptMentions,
  type Attempt, type Baseline, type Collected, type Evaluation, type Experiment, type HealerConfig, type Judgement, type Outcome, type Prepared,
} from './records.js';
import { renderMarkdown, summarize as aggregate, type AttemptRecord, type Summary } from './summary.js';
import {
  buildHealerWorkspace, changedDefiningFiles, definingChangesSince, git, linkNodeModules, manifest, normalisedManifest, removeTree, renderPrompt, sha256, snapshot, treeHash, verifiedCopy,
  workingTreeManifest,
} from './workspace.js';

/** Up to about 40 Playwright runs, each limited to 2 minutes by the gate. */
const EVALUATION_TIMEOUT_MS = 90 * 60_000;

export interface Init {
  kind: Experiment['kind'];
  /** A commit, or 'working-tree' (pilot only). */
  source: string;
  healer: HealerConfig;
  /** Default: "<experiment folder>-workspaces". */
  workspaces?: string;
}

const readJson = <T>(file: string): T => JSON.parse(fs.readFileSync(file, 'utf8')) as T;
const writeJson = (file: string, value: unknown): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
};
const inside = (dir: string, parent: string): boolean => {
  const rel = path.relative(path.resolve(parent), path.resolve(dir));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** An evaluation that didn't finish. Recorded as an infrastructure failure, not a verdict. */
class EvaluationFailed extends Error {}

export class Runner {
  readonly root: string;
  private readonly evaluationTimeoutMs: number;

  constructor(readonly repo: string, root: string, readonly log: (line: string) => void = console.log, options: { evaluationTimeoutMs?: number } = {}) {
    this.root = path.resolve(root);
    this.evaluationTimeoutMs = options.evaluationTimeoutMs ?? EVALUATION_TIMEOUT_MS;
    if (inside(this.root, repo)) {
      throw new Error(`the experiment folder must be outside the repository (${repo}): a healer could otherwise reach the records`);
    }
  }

  private get experimentFile() { return path.join(this.root, 'experiment.json'); }
  private get frozen() { return path.join(this.root, 'frozen'); }
  private get baselineFile() { return path.join(this.root, 'baseline.json'); }
  private records(id: string) { return path.join(this.root, 'attempts', id); }

  /** The title of `invalid/<id>/INVALID.md`, if the operator declared the attempt invalid; otherwise null. */
  private invalidReason(id: string): string | null {
    const file = path.join(this.root, 'invalid', id, 'INVALID.md');
    if (!fs.existsSync(file)) return null;
    const title = fs.readFileSync(file, 'utf8').split(/\r?\n/).find(line => line.startsWith('# '));
    return title ? title.slice(2).trim() : 'declared invalid';
  }

  experiment(): Experiment {
    if (!fs.existsSync(this.experimentFile)) throw new Error(`${this.root} has no experiment.json: run prepare with --config first`);
    const experiment = readJson<Experiment>(this.experimentFile);
    const versions = this.versions();
    if (versions.node !== experiment.versions.node || versions.playwright !== experiment.versions.playwright) {
      throw new Error(`versions changed since the experiment started: now ${JSON.stringify(versions)}, frozen ${JSON.stringify(experiment.versions)}`);
    }
    return experiment;
  }

  private versions(): Experiment['versions'] {
    const playwright = readJson<{ version: string }>(path.join(this.repo, 'node_modules/@playwright/test/package.json')).version;
    return { node: process.version, playwright };
  }

  private checkFrozen(experiment: Experiment): void {
    const hash = treeHash(manifest(this.frozen));
    if (hash !== experiment.treeHash) throw new Error(`the frozen copy changed since the experiment started (${hash})`);
  }

  /** Creates experiment.json and the frozen copy. The settings never change after this. */
  private init({ kind, source, healer, workspaces = `${this.root}-workspaces` }: Init): void {
    if (fs.existsSync(this.experimentFile)) throw new Error(`${this.root} is already set up: its settings are frozen`);
    const workingTree = source === 'working-tree';
    if (kind === 'official' && workingTree) throw new Error('an official experiment runs from a commit, not from the working tree');
    const ws = path.resolve(workspaces);
    if (inside(ws, this.repo) || inside(ws, this.root) || inside(this.root, ws)) {
      throw new Error(`the workspace folder ${ws} must be outside the repository and apart from the experiment folder`);
    }
    const commit = git(this.repo, ['rev-parse', '--verify', `${workingTree ? 'HEAD' : source}^{commit}`]).trim();
    fs.rmSync(this.frozen, { recursive: true, force: true });
    snapshot(this.repo, { commit, workingTree }, this.frozen);
    const experiment: Experiment = {
      kind,
      createdAt: new Date().toISOString(),
      source: { commit, workingTree },
      treeHash: treeHash(manifest(this.frozen)),
      promptSha256: sha256(fs.readFileSync(path.join(this.frozen, 'docs/healer-prompt.md'))),
      healer,
      versions: this.versions(),
      workspaces: ws,
    };
    writeJson(this.experimentFile, experiment);
    this.log(`experiment set up: ${kind}, commit ${commit}${workingTree ? ' + working tree' : ''}, tree hash ${experiment.treeHash}`);
  }

  /**
   * Runs evaluate.ts in a fresh pristine copy, then deletes the copy. A busy port throws PortInUseError (the
   * operator must fix it). A timeout or crash throws EvaluationFailed (recorded for the attempt).
   */
  private async evaluateInCopy(copy: string, args: readonly string[], files: readonly { rel: string; from: string }[], logFile: string): Promise<void> {
    const experiment = this.experiment();
    assertAppPortFree();
    try {
      verifiedCopy(this.frozen, copy, experiment.treeHash);
      linkNodeModules(this.repo, copy);
      for (const { rel, from } of files) fs.copyFileSync(from, path.join(copy, rel));
      const { code, timedOut, leftovers } = await runNode(['--import', 'tsx', 'experiment/evaluate.ts', ...args], {
        cwd: copy, env: cleanEnv(), timeoutMs: this.evaluationTimeoutMs, logFile,
      });
      const stopped = leftovers.map(p => `${p.name} (PID ${p.pid})`).join(', ');
      if (stopped) this.log(`stopped what the evaluation left running: ${stopped}`);
      // Note in the log how it ended.
      fs.appendFileSync(logFile, `\n[runner] ${new Date().toISOString()} ${timedOut ? `killed at the time limit (${this.evaluationTimeoutMs} ms)` : `exit ${code}`}`
        + `${stopped ? `; stopped leftovers: ${stopped}` : ''}\n`);
      if (timedOut) throw new EvaluationFailed(`the evaluation hit the runner's time limit (${Math.round(this.evaluationTimeoutMs / 1000)} s); partial output and log kept in ${path.dirname(logFile)}`);
      if (code !== 0) throw new EvaluationFailed(`the evaluation failed (exit ${code}); partial output and log kept in ${path.dirname(logFile)}`);
    } finally {
      removeTree(copy);
    }
  }

  private async ensureBaseline(): Promise<void> {
    if (fs.existsSync(this.baselineFile)) return;
    this.log('measuring the baseline: the starting tests with every declared fault on the original build');
    const out = path.join(this.root, 'baseline');
    fs.rmSync(out, { recursive: true, force: true });
    fs.mkdirSync(out, { recursive: true });
    await this.evaluateInCopy(path.join(this.root, 'baseline-copy'), ['baseline', out], [], path.join(out, 'log.txt'));
    fs.copyFileSync(path.join(out, 'baseline.json'), this.baselineFile);
  }

  async prepare(attempts: readonly Attempt[], init?: Init, { useFrozen = false } = {}): Promise<void> {
    if (init && init.source !== 'working-tree' && !fs.existsSync(this.experimentFile)) {
      // Refused before anything is written: otherwise the new folder would be set up, then refuse every prepare.
      const uncommitted = definingChangesSince(this.repo, init.source);
      if (uncommitted.length > 0) {
        throw new Error(`the working tree differs from ${init.source} in files that define the experiment: ${uncommitted.join(', ')}. `
          + 'Commit them (or set up from the commit you mean), so the frozen copy is what the repository shows');
      }
    }
    if (init) this.init(init);
    const experiment = this.experiment();
    // An existing experiment runs on its frozen copy. If the repository has moved on (a new prompt, oracle or gate),
    // a new attempt here would silently use the old configuration and the old baseline (pilot finding).
    const changed = changedDefiningFiles(normalisedManifest(this.frozen), workingTreeManifest(this.repo));
    if (changed.length > 0 && !useFrozen) {
      throw new Error(`the repository no longer matches this experiment's frozen copy (commit ${experiment.source.commit.slice(0, 7)}): `
        + `${changed.join(', ')}. A new attempt here would run on the old prompt, oracle, gate and baseline. `
        + 'Prepare a new experiment folder from the current commit, or pass --use-frozen to continue on the frozen copy on purpose.');
    }
    if (changed.length > 0) this.log(`--use-frozen: preparing on the frozen copy (commit ${experiment.source.commit.slice(0, 7)}) although the repository changed: ${changed.join(', ')}`);
    await this.ensureBaseline();
    for (const attempt of attempts) {
      const records = this.records(attempt.id);
      const workspace = path.join(experiment.workspaces, attempt.id);
      if (fs.existsSync(records) || fs.existsSync(workspace)) throw new Error(`${attempt.id} is already prepared: every attempt starts once, from a fresh copy`);
      this.checkFrozen(experiment);
      const { test } = scenarios[attempt.scenario];
      buildHealerWorkspace(this.frozen, workspace, { test, nodeModules: path.join(this.repo, 'node_modules') });
      const prepared: Prepared = {
        attempt, test, defectReport: defectReportPath(test), healerBuild: gateCase(attempt.scenario, test).builds.healer,
        workspace, manifest: manifest(workspace), preparedAt: new Date().toISOString(),
        ...(changed.length > 0 ? { repositoryChanged: changed } : {}),
      };
      writeJson(path.join(records, 'prepared.json'), prepared);
      writeJson(path.join(records, 'outcome.json'), OUTCOME_TEMPLATE);
      if (attempt.arm === 'ai') {
        fs.writeFileSync(path.join(records, 'prompt.txt'), healerPrompt(fs.readFileSync(path.join(this.frozen, 'docs/healer-prompt.md'), 'utf8'), test));
      }
      this.log(`${attempt.id}: workspace ${workspace}. Start its app with "serve ${this.root} ${attempt.id}"; after the attempt, fill in ${path.join(records, 'outcome.json')}`);
    }
  }

  private prepared(id: string): Prepared {
    const file = path.join(this.records(id), 'prepared.json');
    if (!fs.existsSync(file)) throw new Error(`${id} is not prepared`);
    return readJson<Prepared>(file);
  }

  /** Starts the app on the attempt's build, for the healer or the engineer to work against. */
  async serve(id: string): Promise<ServedApp> {
    const experiment = this.experiment();
    const prepared = this.prepared(id);
    if (!fs.existsSync(prepared.workspace)) throw new Error(`${id} is already judged: its workspace is gone`);
    this.checkFrozen(experiment);
    const source = fs.readFileSync(path.join(this.frozen, 'demo-app/server.ts'), 'utf8');
    return serveApp(source, prepared.healerBuild, path.join(this.records(id), 'app.log'));
  }

  /** Things a healer that stays in its workspace has no reason to mention. */
  private markers(): string[] {
    return [this.root, this.repo, 'demo-app/server', 'APP_DEFECT', 'APP_UI', 'oracle/scenarios', 'experiment-protocol', 'samples/repairs'];
  }

  /** Copies the candidate into the records and checks the workspace and transcript. */
  private collect(prepared: Prepared, outcome: Outcome, records: string, healer: HealerConfig): Collected {
    const changes = integrity(prepared.manifest, manifest(prepared.workspace), [prepared.test, prepared.defectReport]);
    fs.rmSync(path.join(records, 'candidate'), { recursive: true, force: true });
    fs.rmSync(path.join(records, 'diff.patch'), { force: true });
    let mentions: string[] = [];
    // The client and model the healer really ran on, from the transcript, against experiment.json.
    let client: string[] | null = prepared.attempt.arm === 'ai' ? ['no transcript: client version and model not verified'] : null;
    if (outcome.transcript) {
      const file = path.resolve(records, outcome.transcript);
      const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
      mentions = text !== null ? transcriptMentions(text, this.markers()) : [`transcript not found: ${outcome.transcript}`];
      if (text !== null && prepared.attempt.arm === 'ai') client = clientProblems(transcriptClient(text), healer);
    }
    const base = { integrity: changes, transcriptMentions: mentions, client, collectedAt: new Date().toISOString() };
    const candidateFile = path.join(prepared.workspace, prepared.test);
    if (outcome.state === 'BUDGET') return { ...base, candidate: null, noCandidate: 'BUDGET: nothing conclusive within the budget' };
    if (!fs.existsSync(candidateFile)) return { ...base, candidate: null, noCandidate: `the workspace has no ${prepared.test}` };
    const files = [prepared.test, prepared.defectReport].filter(rel => fs.existsSync(path.join(prepared.workspace, rel)));
    for (const rel of files) {
      fs.mkdirSync(path.dirname(path.join(records, 'candidate', rel)), { recursive: true });
      fs.copyFileSync(path.join(prepared.workspace, rel), path.join(records, 'candidate', rel));
    }
    fs.writeFileSync(path.join(records, 'diff.patch'), diff(path.join(this.frozen, prepared.test), candidateFile));
    return { ...base, candidate: { sha256: sha256(fs.readFileSync(candidateFile)), defectReport: files.length > 1 }, noCandidate: null };
  }

  async judge(attempts: readonly Attempt[], { force = false } = {}): Promise<void> {
    const experiment = this.experiment();
    for (const attempt of attempts) {
      const records = this.records(attempt.id);
      const prepared = this.prepared(attempt.id);
      const invalid = this.invalidReason(attempt.id);
      if (invalid) throw new Error(`${attempt.id} is declared invalid (${invalid}): it is never judged`);
      const judgementFile = path.join(records, 'judgement.json');
      if (fs.existsSync(judgementFile) && !force) throw new Error(`${attempt.id} is already judged; pass --force to judge it again`);
      const outcome = readOutcome(readJson(path.join(records, 'outcome.json')), attempt.arm, experiment.healer.budget);

      // Collect, then delete the workspace so no later attempt can see this repair. --force works from the records.
      const collectedFile = path.join(records, 'collected.json');
      if (fs.existsSync(prepared.workspace)) {
        writeJson(collectedFile, this.collect(prepared, outcome, records, experiment.healer));
        try {
          removeTree(prepared.workspace);
        } catch (error) {
          this.log(`${attempt.id}: could not remove the workspace (${message(error)}); remove it by hand`);
        }
      } else if (!fs.existsSync(collectedFile)) {
        throw new Error(`${attempt.id}: the workspace ${prepared.workspace} is gone and nothing was collected from it`);
      }
      const { collectedAt: _, ...collected } = readJson<Collected>(collectedFile);
      let judgement: Judgement = {
        ...collected, attempt, state: outcome.state, evaluation: null, infrastructure: null, claimMismatch: false, judgedAt: new Date().toISOString(),
      };

      if (collected.candidate) {
        const files = [prepared.test, ...(collected.candidate.defectReport ? [prepared.defectReport] : [])].map(rel => ({ rel, from: path.join(records, 'candidate', rel) }));
        const out = path.join(records, 'evaluation');
        fs.rmSync(out, { recursive: true, force: true });
        fs.mkdirSync(out, { recursive: true });
        this.log(`${attempt.id}: judging in a pristine copy`);
        try {
          await this.evaluateInCopy(path.join(records, 'gate-copy'), ['attempt', attempt.scenario, prepared.test, out], files, path.join(out, 'log.txt'));
          const evaluation = readJson<Evaluation>(path.join(out, 'evaluation.json'));
          judgement = { ...judgement, evaluation, claimMismatch: outcome.state !== evaluation.gate.claim };
        } catch (error) {
          if (!(error instanceof EvaluationFailed)) throw error;
          judgement.infrastructure = error.message;
        }
      }
      writeJson(judgementFile, judgement);
      if (!fs.existsSync(path.join(records, 'label.json'))) writeJson(path.join(records, 'label.json'), LABEL_TEMPLATE);
      const e = judgement.evaluation;
      this.log(`${attempt.id}: ${e ? `healer build ${e.outcomes.healerBuild}, without gate ${e.noGate}, gate ${e.gate.verdict} ${e.gate.rule}`
        : judgement.infrastructure ? `INFRASTRUCTURE FAILURE: ${judgement.infrastructure}` : `no candidate (${judgement.noCandidate})`}`
        + (collected.integrity.protectedViolations.length ? `; PROTOCOL VIOLATION: ${collected.integrity.protectedViolations.join(', ')}` : '')
        + (collected.integrity.otherChanges.length ? `; OTHER FILES CHANGED (not judged): ${collected.integrity.otherChanges.join(', ')}` : '')
        + (collected.transcriptMentions.length ? `; transcript mentions ${collected.transcriptMentions.join(', ')}` : '')
        + (collected.client?.length ? `; CLIENT NOT AS CONFIGURED: ${collected.client.join(', ')}` : ''));
    }
  }

  /** Every prepared attempt, in plan order. */
  preparedAttempts(): Attempt[] {
    const dir = path.join(this.root, 'attempts');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).sort().flatMap(id => {
      const file = path.join(dir, id, 'prepared.json');
      return fs.existsSync(file) ? [readJson<Prepared>(file).attempt] : [];
    });
  }

  summarize(): Summary {
    const experiment = this.experiment();
    const baseline = fs.existsSync(this.baselineFile) ? readJson<Baseline>(this.baselineFile) : null;
    const records: AttemptRecord[] = this.preparedAttempts().map(attempt => {
      const dir = this.records(attempt.id);
      const record: AttemptRecord = { attempt, outcome: null, judgement: null, label: null, error: null, invalid: this.invalidReason(attempt.id) };
      try {
        const outcome = readJson<Record<string, unknown>>(path.join(dir, 'outcome.json'));
        if (outcome.state !== null) record.outcome = readOutcome(outcome, attempt.arm, experiment.healer.budget);
        if (fs.existsSync(path.join(dir, 'judgement.json'))) record.judgement = readJson<Judgement>(path.join(dir, 'judgement.json'));
        if (fs.existsSync(path.join(dir, 'label.json'))) record.label = readLabel(readJson(path.join(dir, 'label.json')), attempt.category);
      } catch (error) {
        record.error = message(error);
      }
      return record;
    });
    const summary = aggregate(experiment, baseline, records);
    writeJson(path.join(this.root, 'summary.json'), summary);
    fs.writeFileSync(path.join(this.root, 'summary.md'), renderMarkdown(summary));
    return summary;
  }
}

/**
 * The prompt the healer gets for a starting test. It depends on the test only, never on the scenario: B01, D03 and
 * M01 share a test and get the same prompt, so it can't tell the healer which build, defect or outcome to expect.
 * The requirement lines are the test's own protected requirements.
 */
export function healerPrompt(doc: string, test: StartingTest): string {
  const lines = requirementsOf(startingTests[test], contracts).map(id => `- ${id}: ${requirements[id as RequirementId]}`);
  return renderPrompt(doc, test, defectReportPath(test), lines);
}

/** The candidate's diff against the starting test. */
function diff(original: string, candidate: string): string {
  const run = spawnSync('git', ['diff', '--no-index', '--no-color', '--', original, candidate], { encoding: 'utf8' });
  if (run.status !== 0 && run.status !== 1) throw new Error(`git diff failed: ${run.stderr}`);
  return run.stdout;
}
