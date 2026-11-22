import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, test } from 'node:test';
import type { JSONReport, JSONReportTest } from '@playwright/test/reporter';
import { parseReport, specFilter } from './run-spec.js';

const SPEC = 'samples/repairs/candidate.spec.ts';

// Only the fields parseReport reads; the rest of Playwright's report is irrelevant here.
type Status = 'passed' | 'failed' | 'skipped' | 'interrupted';
const testWith = (status: Status, errors: string[] = [], annotations: { type: string; description?: string }[] = []) =>
  ({
    expectedStatus: status === 'skipped' ? 'skipped' : 'passed',
    annotations: [],
    results: [{ status, errors: errors.map(message => ({ message })), annotations }],
  }) as unknown as JSONReportTest;
const report = (tests: JSONReportTest[], errors: { message: string; file?: string }[] = []) =>
  ({
    suites: [{ specs: tests.map(t => ({ tests: [t] })), suites: [] }],
    errors: errors.map(({ message, file }) => ({ message, ...(file ? { location: { file, line: 1, column: 1 } } : {}) })),
  }) as unknown as JSONReport;
const parse = (r: JSONReport) => parseReport(r, [], SPEC);

describe('test results', () => {
  test('reads status, expected status and the first error without colour codes', () =>
    assert.deepEqual(parse(report([testWith('failed', ['Error: \u001b[31mboom\u001b[39m', 'second'])])), {
      status: 'failed', expectedStatus: 'passed', error: 'Error: boom', events: [],
    }));
  test('reads the reason given to test.skip() or test.fixme()', () => {
    assert.equal(parse(report([testWith('skipped', [], [{ type: 'skip', description: 'REQ-002: missing' }])])).skipReason, 'REQ-002: missing');
    assert.equal(parse(report([testWith('skipped', [], [{ type: 'fixme' }])])).skipReason, '');
  });
  test('a timed-out locator or a failed assertion is a real test failure', () =>
    assert.equal(parse(report([testWith('failed', ['TimeoutError: locator.click: Timeout 15000ms exceeded'])])).status, 'failed'));
});

describe('the candidate file is invalid (held against the candidate)', () => {
  test('several tests in one file', () => assert.equal(parse(report([testWith('passed'), testWith('passed')])).status, 'invalid-file'));
  test('no test in the file', () => {
    assert.equal(parse(report([])).status, 'invalid-file');
    assert.equal(parse(report([], [{ message: 'Error: No tests found.\nMake sure that arguments are regular expressions' }])).status, 'invalid-file');
  });
  test('a syntax error located in the candidate (absolute path, any case), keeping Playwright\'s message', () => {
    const result = parse(report([], [
      { message: 'SyntaxError: candidate.spec.ts: Unexpected token (2:34)', file: path.resolve(SPEC).toUpperCase() },
      { message: 'Error: No tests found.' },
    ]));
    assert.equal(result.status, 'invalid-file');
    assert.match(result.error, /SyntaxError: candidate\.spec\.ts: Unexpected token/);
  });
});

describe('infrastructure failures (never held against the candidate)', () => {
  test('the app server could not start', () =>
    assert.equal(parse(report([], [{ message: 'Error: Process from config.webServer was not able to start. Exit code: 1' }])).status, 'not-run'));
  test('the app server port is already in use', () =>
    assert.equal(parse(report([], [{ message: 'Error: http://127.0.0.1:4173/health is already used, make sure that nothing is running on the port/url' }])).status, 'not-run'));
  test('an error located in protected code rather than in the candidate', () =>
    assert.equal(parse(report([], [{ message: 'TypeError: x is not a function', file: path.resolve('oracle/checks.ts') }])).status, 'not-run'));
  test('the app became unreachable or the browser failed to launch during the test', () => {
    assert.equal(parse(report([testWith('failed', ['Error: page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:4173/'])])).status, 'not-run');
    assert.equal(parse(report([testWith('failed', ['Error: apiRequestContext.get: connect ECONNREFUSED 127.0.0.1:4173'])])).status, 'not-run');
    assert.equal(parse(report([testWith('failed', ["Error: browserType.launch: Executable doesn't exist"])])).status, 'not-run');
  });
  test('an interrupted run', () => assert.equal(parse(report([testWith('interrupted')])).status, 'not-run'));
});

describe('selecting the candidate file', () => {
  // The same parsing Playwright applies to a CLI file argument (forceRegExp).
  const asPlaywright = (arg: string) => {
    const match = arg.match(/^\/(.*)\/([gi]*)$/);
    assert.ok(match, 'the filter must be a /regex/');
    return new RegExp(match[1]!, match[2]);
  };
  const unix = (p: string) => path.resolve(p).split(path.sep).join('/');
  test('matches the candidate, given with backslashes, forward slashes or as an absolute path', () => {
    for (const spec of ['samples\\repairs\\good-testids.spec.ts', 'samples/repairs/good-testids.spec.ts', path.resolve('samples/repairs/good-testids.spec.ts')]) {
      if (spec.includes('\\') && path.sep !== '\\') continue;
      assert.match(unix('samples/repairs/good-testids.spec.ts'), asPlaywright(specFilter(spec)), spec);
    }
  });
  test('matches no other file: not a longer name, not a file elsewhere with the same name', () => {
    const filter = asPlaywright(specFilter('tests/checkout.spec.ts'));
    assert.doesNotMatch(unix('samples/repairs/tests/checkout.spec.ts'), filter);
    assert.doesNotMatch(unix('tests/checkout.spec.ts.bak'), filter);
    assert.doesNotMatch(unix('tests/checkoutXspec.ts'), filter);
  });
  test('the filter is not read as a file:line location', () => assert.doesNotMatch(specFilter('tests/checkout.spec.ts'), /:\d+:?\d*$/));
});

describe('runs Playwright did not complete as asked', () => {
  test('a test that set its own retries is judged by its first attempt', () => {
    const retried = {
      expectedStatus: 'passed',
      annotations: [],
      results: [
        { status: 'failed', errors: [{ message: 'Error: first' }], annotations: [] },
        { status: 'passed', errors: [], annotations: [] },
      ],
    } as unknown as JSONReportTest;
    const result = parse(report([retried]));
    assert.deepEqual([result.status, result.error], ['failed', 'Error: first']);
  });
  test('a skip without a skip annotation means Playwright never ran the test', () =>
    assert.equal(parse(report([testWith('skipped')])).status, 'not-run'));
  test("the gate's time limit ran out", () =>
    assert.equal(parse(report([testWith('skipped')], [{ message: 'Timed out waiting 90s for the test suite to run' }])).status, 'not-run'));
});
