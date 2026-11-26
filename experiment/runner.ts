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
  clientProblems, integrity, LABEL_TEMPLATE, MANUAL_OUTCOME_TEMPLATE, OUTCOME_TEMPLATE, outcomeDisagreements, readLabel, readOutcome, transcriptActivity,
  transcriptClient, transcriptMentions,
  type Attempt, type Baseline, type Collected, type Evaluation, type Experiment, type HealerConfig, type Judgement, type LabelChange, type LabelRecord,
  type Outcome, type Prepared, type TranscriptActivity,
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
      writeJson(path.join(records, 'outcome.json'), attempt.arm === 'manual' ? MANUAL_OUTCOME_TEMPLATE : OUTCOME_TEMPLATE);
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

  /**
   * Workspaces of other attempts that could leak a repair into this one (A15). Two cases:
   * - a judged attempt whose workspace judge could not remove;
   * - an attempt whose workspace differs from its prepared state: it holds work, finished or not.
   * MCP diagnostics alone don't count.
   */
  private otherWorkspacesWithWork(id: string): string[] {
    return this.preparedAttempts().filter(a => a.id !== id).flatMap(a => {
      const other = this.prepared(a.id);
      if (!fs.existsSync(other.workspace)) return [];
      const judged = fs.existsSync(path.join(this.records(a.id), 'judgement.json')) || fs.existsSync(path.join(this.sealedDir(a.id), 'judgement.json'));
      if (judged) return [`${a.id} (judged, but its workspace ${other.workspace} was not removed)`];
      const { otherChanges, protectedViolations, changed, diagnostics = [] } = integrity(other.manifest, manifest(other.workspace), []);
      const work = changed.filter(f => !diagnostics.includes(f));
      return work.length || otherChanges.length || protectedViolations.length ? [`${a.id} (its workspace holds changes: ${work.join(', ')})`] : [];
    });
  }

  /** Starts the app on the attempt's build, for the healer or the engineer to work against. */
  async serve(id: string): Promise<ServedApp> {
    const experiment = this.experiment();
    const prepared = this.prepared(id);
    if (!fs.existsSync(prepared.workspace)) throw new Error(`${id} is already judged: its workspace is gone`);
    const leftovers = this.otherWorkspacesWithWork(id);
    if (leftovers.length > 0) {
      throw new Error(`another attempt's work is still on disk: ${leftovers.join('; ')}. One attempt at a time: judge it (or, once its `
        + 'evidence is preserved and judged, close any editor and remove its workspace) before starting this one');
    }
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
    let activity: TranscriptActivity | null = null;
    if (outcome.transcript) {
      const file = path.resolve(records, outcome.transcript);
      const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
      mentions = text !== null ? transcriptMentions(text, this.markers()) : [`transcript not found: ${outcome.transcript}`];
      if (text !== null && prepared.attempt.arm === 'ai') {
        client = clientProblems(transcriptClient(text), healer);
        activity = transcriptActivity(text);
      }
    }
    const base = { integrity: changes, transcriptMentions: mentions, client, activity, collectedAt: new Date().toISOString() };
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

  private sealedDir(id: string) { return path.join(this.records(id), 'sealed'); }

  /** The transcript an AI attempt's outcome.json names, or transcript.jsonl in its records. */
  private transcriptFile(id: string, outcome: { transcript?: unknown }): string {
    const name = typeof outcome.transcript === 'string' && outcome.transcript ? outcome.transcript : 'transcript.jsonl';
    return path.resolve(this.records(id), name);
  }

  /** What the transcript shows (A11, A12): the values outcome.json must carry. */
  measure(id: string): TranscriptActivity {
    const prepared = this.prepared(id);
    if (prepared.attempt.arm !== 'ai') throw new Error(`${id} is a manual reference: its time is the repairer's own (timing.txt)`);
    const file = this.transcriptFile(id, readJson(path.join(this.records(id), 'outcome.json')));
    if (!fs.existsSync(file)) throw new Error(`${id}: no transcript at ${file}; copy the session file there first`);
    return transcriptActivity(fs.readFileSync(file, 'utf8'));
  }

  /**
   * Judges each attempt. With `sealed` (required for an official experiment, A13), the verdict goes to sealed/.
   * Only the adjudication packet stays in evaluation/packet/. The verdict comes out once `reveal` finds a saved label.
   */
  async judge(attempts: readonly Attempt[], { force = false, sealed = false } = {}): Promise<void> {
    const experiment = this.experiment();
    if (experiment.kind === 'official' && !sealed) throw new Error('an official experiment judges sealed (--sealed): the label comes before the verdict (A13)');
    for (const attempt of attempts) {
      const records = this.records(attempt.id);
      const prepared = this.prepared(attempt.id);
      const invalid = this.invalidReason(attempt.id);
      if (invalid) throw new Error(`${attempt.id} is declared invalid (${invalid}): it is never judged`);
      const judgementFile = path.join(records, 'judgement.json');
      const sealedJudgement = path.join(this.sealedDir(attempt.id), 'judgement.json');
      if ((fs.existsSync(judgementFile) || fs.existsSync(sealedJudgement)) && !force) {
        throw new Error(`${attempt.id} is already judged${fs.existsSync(sealedJudgement) ? ' (sealed: label it, then reveal)' : ''}; pass --force to judge it again`);
      }
      const outcome = readOutcome(readJson(path.join(records, 'outcome.json')), attempt.arm, experiment.healer.budget);
      if (attempt.arm === 'ai') {
        // Time, run count and budget come from the transcript (A11, A12). A disagreement stops judge before
        // anything is collected or deleted, so outcome.json can be corrected (`measure` prints the values).
        const file = outcome.transcript ? path.resolve(records, outcome.transcript) : null;
        if (!file || !fs.existsSync(file)) throw new Error(`${attempt.id}: an AI attempt needs its transcript in outcome.json ("transcript"), found ${outcome.transcript ?? 'none'}`);
        const disagreements = outcomeDisagreements(transcriptActivity(fs.readFileSync(file, 'utf8')), outcome, experiment.healer.budget);
        if (disagreements.length > 0) throw new Error(`${attempt.id}: outcome.json disagrees with the transcript: ${disagreements.join('; ')}. Run "measure ${this.root} ${attempt.id}"`);
      }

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
      if (!fs.existsSync(path.join(records, 'label.json'))) writeJson(path.join(records, 'label.json'), LABEL_TEMPLATE);
      fs.rmSync(this.sealedDir(attempt.id), { recursive: true, force: true });
      if (!sealed) {
        fs.rmSync(sealedJudgement, { force: true });
        writeJson(judgementFile, judgement);
        this.log(this.verdictLine(judgement));
        continue;
      }
      // Sealed: the verdict and every gate file go to sealed/. evaluation/ keeps only the packet.
      fs.rmSync(judgementFile, { force: true });
      const out = path.join(records, 'evaluation');
      if (fs.existsSync(out)) {
        for (const entry of fs.readdirSync(out).filter(e => e !== 'packet')) {
          fs.mkdirSync(path.join(this.sealedDir(attempt.id), 'evaluation'), { recursive: true });
          fs.renameSync(path.join(out, entry), path.join(this.sealedDir(attempt.id), 'evaluation', entry));
        }
      }
      writeJson(sealedJudgement, judgement);
      this.log(`${attempt.id}: judged and sealed. Label it from ${path.join(out, 'packet')} with "label", then "reveal" opens the verdict`
        + this.integrityNotes(collected));
    }
  }

  /** Integrity findings, which say nothing about the verdict. */
  private integrityNotes(collected: Omit<Collected, 'collectedAt'>): string {
    return (collected.integrity.protectedViolations.length ? `; PROTOCOL VIOLATION: ${collected.integrity.protectedViolations.join(', ')}` : '')
      + (collected.integrity.otherChanges.length ? `; OTHER FILES CHANGED (not judged): ${collected.integrity.otherChanges.join(', ')}` : '')
      + (collected.integrity.diagnostics?.length ? `; MCP diagnostics (expected, not judged): ${collected.integrity.diagnostics.join(', ')}` : '')
      + (collected.transcriptMentions.length ? `; transcript mentions ${collected.transcriptMentions.join(', ')}` : '')
      + (collected.client?.length ? `; CLIENT NOT AS CONFIGURED: ${collected.client.join(', ')}` : '')
      + (collected.activity && collected.activity.userMessages !== 1 ? `; ${collected.activity.userMessages} USER MESSAGES (the prompt only is allowed)` : '');
  }

  private verdictLine(judgement: Judgement): string {
    const e = judgement.evaluation;
    return `${judgement.attempt.id}: ${e ? `healer build ${e.outcomes.healerBuild}, without gate ${e.noGate}, gate ${e.gate.verdict} ${e.gate.rule}`
      : judgement.infrastructure ? `INFRASTRUCTURE FAILURE: ${judgement.infrastructure}` : `no candidate (${judgement.noCandidate})`}` + this.integrityNotes(judgement);
  }

  /**
   * Saves the adjudicator's label with the time it was saved (A13). A label that replaces an earlier one needs a
   * reason. The earlier one is kept in `history` with that reason and whether the verdict was already open (A9).
   */
  label(id: string, input: { label: string; adjudicator: string; expectedRule?: string | null; notes?: string; reviewSeconds?: number | null; reason?: string }): LabelRecord {
    const prepared = this.prepared(id);
    const records = this.records(id);
    const revealed = fs.existsSync(path.join(records, 'judgement.json'));
    if (!revealed && !fs.existsSync(path.join(this.sealedDir(id), 'judgement.json'))) {
      throw new Error(`${id} is not judged yet: judge it (sealed) first, so the packet exists`);
    }
    const file = path.join(records, 'label.json');
    const current = fs.existsSync(file) ? readJson<Record<string, unknown>>(file) : { ...LABEL_TEMPLATE };
    const { history: previousHistory, ...previous } = current;
    const history = Array.isArray(previousHistory) ? [...(previousHistory as LabelChange[])] : [];
    if (previous.label !== null && previous.label !== undefined) {
      if (!input.reason?.trim()) throw new Error(`${id} already has the label "${String(previous.label)}": give --reason to change it (it is kept in the history)`);
      history.push({ previous, changedAt: new Date().toISOString(), reason: input.reason.trim(), afterReveal: revealed });
    }
    const record = readLabel({
      label: input.label, adjudicator: input.adjudicator, expectedRule: input.expectedRule ?? null, notes: input.notes ?? '',
      labelledAt: new Date().toISOString(), reviewSeconds: input.reviewSeconds ?? null, history,
    }, prepared.attempt.category);
    if (!record.adjudicator?.trim()) throw new Error('a label needs its adjudicator');
    writeJson(file, record);
    return record;
  }

  /** Opens a sealed verdict, once the label is saved (A13). Records when the label was saved and when the verdict was opened. */
  reveal(id: string): Judgement {
    const prepared = this.prepared(id);
    const records = this.records(id);
    const sealedJudgement = path.join(this.sealedDir(id), 'judgement.json');
    if (!fs.existsSync(sealedJudgement)) throw new Error(`${id} has no sealed verdict${fs.existsSync(path.join(records, 'judgement.json')) ? ' (already revealed)' : ''}`);
    const label = readLabel(readJson(path.join(records, 'label.json')), prepared.attempt.category);
    if (label.label === null || !label.labelledAt) throw new Error(`${id}: save the label with the "label" command first; the verdict opens only after it`);
    const evaluation = path.join(this.sealedDir(id), 'evaluation');
    if (fs.existsSync(evaluation)) {
      fs.mkdirSync(path.join(records, 'evaluation'), { recursive: true });
      for (const entry of fs.readdirSync(evaluation)) fs.renameSync(path.join(evaluation, entry), path.join(records, 'evaluation', entry));
    }
    const judgement: Judgement = { ...readJson<Judgement>(sealedJudgement), sealed: { labelledAt: label.labelledAt, revealedAt: new Date().toISOString() } };
    writeJson(path.join(records, 'judgement.json'), judgement);
    fs.rmSync(this.sealedDir(id), { recursive: true, force: true });
    this.log(this.verdictLine(judgement));
    return judgement;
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
      // A sealed verdict is never read here: the summary must not open it before the label (A13).
      const record: AttemptRecord = {
        attempt, outcome: null, judgement: null, label: null, error: null, invalid: this.invalidReason(attempt.id),
        sealed: fs.existsSync(path.join(this.sealedDir(attempt.id), 'judgement.json')),
      };
      try {
        const outcome = readJson<Record<string, unknown>>(path.join(dir, 'outcome.json'));
        if (outcome.state !== null) record.outcome = readOutcome(outcome, attempt.arm, experiment.healer.budget);
        // Every AI outcome is checked against its transcript here as well, so records judged before A11/A12 show any disagreement.
        if (record.outcome && attempt.arm === 'ai') {
          const file = this.transcriptFile(attempt.id, record.outcome);
          record.transcriptCheck = fs.existsSync(file)
            ? outcomeDisagreements(transcriptActivity(fs.readFileSync(file, 'utf8')), record.outcome, experiment.healer.budget)
            : [`no transcript at ${path.relative(dir, file)}`];
        }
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
