/**
 * Usage:
 *   npm run experiment -- prepare <dir> <attempt...> [--config <healer.json>] [--source <commit>|working-tree] [--pilot] [--workspaces <dir>] [--use-frozen]
 *     An existing experiment refuses to prepare when the repository's prompt, app, oracle, gate, tests, samples,
 *     runner or project configuration differ from its frozen copy; --use-frozen continues on the frozen copy on purpose.
 *   npm run experiment -- serve <dir> <attempt>      runs the app for the healer until Ctrl+C
 *     Refused while another attempt's workspace holds work or a judged workspace was left behind (A15).
 *   npm run experiment -- measure <dir> <attempt>    prints the transcript's healer time and run count for outcome.json (A11, A12)
 *   npm run experiment -- judge <dir> <attempt...> [--sealed] [--force]
 *     --sealed (required for an official experiment) keeps the verdict in sealed/ until reveal (A13).
 *   npm run experiment -- label <dir> <attempt> --label <label> --adjudicator <name> [--expected-rule <rule>] [--notes <text>]
 *                                               [--review-seconds <n>] [--reason <text>]
 *     Saves label.json with the time it was saved. Replacing a label needs --reason; the old one is kept (A9, A13).
 *   npm run experiment -- reveal <dir> <attempt>     opens a sealed verdict once the label is saved
 *   npm run experiment -- summarize <dir>
 *
 * <dir> is the experiment folder, outside this repository. The first prepare needs --config.
 * <attempt> is B01-1 ... M04-3, B01-manual ... M04-manual, "ai" (all 36), "manual" (all 8),
 * or, for judge, "prepared" (all prepared attempts).
 * Exit code: 0 done, 2 error.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { expandAttempts, parseAttemptId, readHealerConfig } from './records.js';
import { Runner } from './runner.js';

const usage = 'Usage: npm run experiment -- prepare|serve|measure|judge|label|reveal|summarize <dir> [attempt...] (see experiment/cli.ts)';
const repo = path.resolve(import.meta.dirname, '..');

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string' }, source: { type: 'string' }, pilot: { type: 'boolean' }, force: { type: 'boolean' }, workspaces: { type: 'string' },
      'use-frozen': { type: 'boolean' }, sealed: { type: 'boolean' },
      label: { type: 'string' }, adjudicator: { type: 'string' }, 'expected-rule': { type: 'string' }, notes: { type: 'string' },
      'review-seconds': { type: 'string' }, reason: { type: 'string' },
    },
  });
  const [command, dir, ...ids] = positionals;
  if (!command || !dir) throw new Error(usage);
  const runner = new Runner(repo, dir);
  const one = () => {
    if (ids.length !== 1) throw new Error(`${command} takes one attempt`);
    return parseAttemptId(ids[0]!);
  };
  if (command === 'prepare') {
    const init = values.config
      ? {
          kind: values.pilot ? ('pilot' as const) : ('official' as const),
          source: values.source ?? 'HEAD',
          healer: readHealerConfig(JSON.parse(fs.readFileSync(values.config, 'utf8'))),
          ...(values.workspaces ? { workspaces: values.workspaces } : {}),
        }
      : undefined;
    await runner.prepare(expandAttempts(ids), init, { useFrozen: values['use-frozen'] ?? false });
  } else if (command === 'serve') {
    const attempt = one();
    const app = await runner.serve(attempt.id);
    console.log(`The app for ${attempt.id} is running on http://127.0.0.1:4173 (its build is in the records, not the workspace). Press Ctrl+C to stop it before judging.`);
    throw new Error(`the app stopped by itself (exit ${await app.exited}); see ${path.join(runner.root, 'attempts', attempt.id, 'app.log')}`);
  } else if (command === 'measure') {
    const activity = runner.measure(one().id);
    console.log(JSON.stringify(activity, null, 2));
    console.log(`\nFor outcome.json: "wallTimeSeconds": ${activity.healerSeconds === null ? 'unknown (no prompt or final message)' : Math.round(activity.healerSeconds)}, "reruns": ${activity.runs}`
      + (activity.userMessages !== 1 ? `\nNote: ${activity.userMessages} user messages; the protocol allows the prompt only` : ''));
  } else if (command === 'judge') {
    const attempts = ids.length === 1 && ids[0] === 'prepared' ? runner.preparedAttempts() : expandAttempts(ids);
    if (attempts.length === 0) throw new Error('name the attempts to judge');
    await runner.judge(attempts, { force: values.force ?? false, sealed: values.sealed ?? false });
  } else if (command === 'label') {
    const attempt = one();
    if (!values.label || !values.adjudicator) throw new Error('label needs --label and --adjudicator');
    const reviewSeconds = values['review-seconds'] === undefined ? null : Number(values['review-seconds']);
    if (reviewSeconds !== null && !Number.isFinite(reviewSeconds)) throw new Error('--review-seconds must be a number');
    const record = runner.label(attempt.id, {
      label: values.label, adjudicator: values.adjudicator, expectedRule: values['expected-rule'] ?? null, notes: values.notes ?? '', reviewSeconds,
      ...(values.reason ? { reason: values.reason } : {}),
    });
    console.log(`${attempt.id}: labelled ${record.label} by ${record.adjudicator} at ${record.labelledAt}${record.history?.length ? ` (${record.history.length} earlier label(s) kept in history)` : ''}`);
  } else if (command === 'reveal') {
    runner.reveal(one().id);
  } else if (command === 'summarize') {
    runner.summarize();
    console.log(fs.readFileSync(path.join(runner.root, 'summary.md'), 'utf8'));
  } else {
    throw new Error(usage);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}
