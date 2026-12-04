// Safety Gate Quick Mode: lifecycle reporter, added next to the project's own reporters for Quick Mode runs only.
// Plain JavaScript with no imports from this package, because the project's own Playwright loads it.
import fs from 'node:fs';
import path from 'node:path';

const strip = s => String(s ?? '').replace(/\u001b\[[0-9;]*m/g, '');

export default class QuickModeReporter {
  constructor(options = {}) {
    this.file = options.file ?? process.env.SAFETY_GATE_QUICK_EVENTS;
    this.rootDir = '';
  }
  printsToStdio() {
    return false;
  }
  write(event) {
    if (this.file) fs.appendFileSync(this.file, JSON.stringify(event) + '\n', 'utf8');
  }
  onBegin(config, suite) {
    this.rootDir = config.rootDir;
    this.write({ type: 'begin', t: Date.now(), workers: config.workers, projects: config.projects.map(p => p.name), tests: suite.allTests().length });
  }
  describeTest(test) {
    const [, project = '', , ...titles] = test.titlePath();
    const file = path.relative(this.rootDir, test.location.file).split(path.sep).join('/');
    return {
      id: test.id,
      project,
      file,
      line: test.location.line,
      title: titles.join(' › '),
      // A line for Playwright's --test-list.
      listLine: `[${project}] › ${file} › ${titles.join(' › ')}`,
    };
  }
  onTestBegin(test, result) {
    this.write({ type: 'test-begin', id: test.id, slot: result.parallelIndex, start: result.startTime.getTime(), t: Date.now() });
  }
  onTestEnd(test, result) {
    this.write({
      type: 'test-end',
      ...this.describeTest(test),
      slot: result.parallelIndex,
      start: result.startTime.getTime(),
      duration: result.duration,
      t: Date.now(),
      retry: result.retry,
      status: result.status,
      expectedStatus: test.expectedStatus,
      errors: result.errors.map(e => strip(e.message).slice(0, 2000)),
    });
  }
  onError(error) {
    this.write({ type: 'error', message: strip(error.message ?? error.value).slice(0, 2000) });
  }
  onEnd(result) {
    this.write({ type: 'end', status: result.status, t: Date.now() });
  }
}
