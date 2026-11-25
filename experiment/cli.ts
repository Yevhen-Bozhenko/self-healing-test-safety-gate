/**
 * Usage:
 *   npm run experiment -- prepare <dir> <attempt...> [--config <healer.json>] [--source <commit>|working-tree] [--pilot] [--workspaces <dir>] [--use-frozen]
 *     An existing experiment refuses to prepare when the repository's prompt, app, oracle, gate, tests, samples,
 *     runner or project configuration differ from its frozen copy; --use-frozen continues on the frozen copy on purpose.
 *   npm run experiment -- serve <dir> <attempt>      runs the app for the healer until Ctrl+C
 *   npm run experiment -- judge <dir> <attempt...> [--force]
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

const usage = 'Usage: npm run experiment -- prepare|serve|judge|summarize <dir> [attempt...] (see experiment/cli.ts)';
const repo = path.resolve(import.meta.dirname, '..');

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string' }, source: { type: 'string' }, pilot: { type: 'boolean' }, force: { type: 'boolean' }, workspaces: { type: 'string' },
      'use-frozen': { type: 'boolean' },
    },
  });
  const [command, dir, ...ids] = positionals;
  if (!command || !dir) throw new Error(usage);
  const runner = new Runner(repo, dir);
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
    if (ids.length !== 1) throw new Error('serve takes one attempt');
    const attempt = parseAttemptId(ids[0]!);
    const app = await runner.serve(attempt.id);
    console.log(`The app for ${attempt.id} is running on http://127.0.0.1:4173 (its build is in the records, not the workspace). Press Ctrl+C to stop it before judging.`);
    throw new Error(`the app stopped by itself (exit ${await app.exited}); see ${path.join(runner.root, 'attempts', attempt.id, 'app.log')}`);
  } else if (command === 'judge') {
    const attempts = ids.length === 1 && ids[0] === 'prepared' ? runner.preparedAttempts() : expandAttempts(ids);
    if (attempts.length === 0) throw new Error('name the attempts to judge');
    await runner.judge(attempts, { force: values.force ?? false });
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
