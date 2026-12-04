# Safety Gate Quick Mode: details

The short version is in [README.md](README.md). This page has everything else: requirements in full, options, exit
codes, the output folder, how requests are matched to tests, process cleanup, troubleshooting and feedback.

## Requirements

- **Node.js 22.13 or newer** (tested with 24.18; the GitHub workflow uses 22).
- **Playwright Test** installed in your project (`@playwright/test`). Tested with **1.60** and **1.65**. It needs
  **1.56 or newer**, the first version with `--test-list` (absent from Playwright's `program.ts` at v1.55.0, present at
  v1.56.0, and listed in the 1.56 release notes). With an older version Quick Mode stops with a message (exit code `2`)
  before the baseline run.
- **Chromium.** Quick Mode runs only your Chromium projects. Install the browser your Playwright version expects with
  `npx playwright install chromium` if your tests don't already run on this machine.
- **Your app must call its API from the browser over HTTP or HTTPS** (`fetch` or `XMLHttpRequest`, answers with a
  JSON `content-type`). Quick Mode sees only what goes through the browser. Calls made on your server (server-side
  rendering), calls answered by `page.route()` mocks or by a service worker's cache, and requests sent with
  Playwright's `request` fixture are not seen.
- Your suite should already pass with `npx playwright test`. Tests that fail without Quick Mode are not judged.

## Running it

From your own project folder (the one with `playwright.config.ts` or `.js`, `.mjs`, ...):

```bash
npx playwright install chromium     # skip if your tests already run on this machine
npx -y github:Yevhen-Bozhenko/self-healing-test-safety-gate#feature/quick-mode quick
```

The `npx -y github:` command downloads Quick Mode from GitHub into npm's cache (`-y` skips npm's "Ok to proceed?"
question); nothing is added to your `package.json`. On Windows PowerShell, if you see "running scripts is disabled",
use `npx.cmd` instead of `npx`, or run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` once.

While it runs, Quick Mode prints one line per fault run as it ends, with its counts, for example:

```text
  [2/5] http-500 on GET http://localhost:3000/todo: 7 weakness candidates, 16 failed (to confirm), 0 inconclusive (98 s)
```

followed by that run's weakness candidates, one per test. Failures are only counted there: they stay "to confirm"
until Quick Mode has rerun those tests once without any fault, at the end. `--verbose` prints every test's result
of every fault run as well. The fault runs that rerun the fewest tests go first, so the first findings come early. At
the end, weakness candidates are listed grouped by fault and endpoint. Then open `safety-gate-quick/report.md`.

If your config is not in the current folder or has another name, point at it:

```bash
npx -y github:Yevhen-Bozhenko/self-healing-test-safety-gate#feature/quick-mode quick --config e2e/playwright.config.ts
```

To try it on part of the suite first, pass Playwright arguments after `--`, and cap the number of Playwright runs:

```bash
npx -y github:Yevhen-Bozhenko/self-healing-test-safety-gate#feature/quick-mode quick --max-runs 4 -- --grep "checkout"
```

Add `safety-gate-quick/` to your `.gitignore`.

How long it takes: one full run of your suite (the baseline), then one run per (endpoint, fault) pair with only the
tests that called that endpoint, then one clean rerun of the tests that failed under a fault. A test that fails by
waiting for an `expect` timeout makes every fault run that breaks it slower. On the 6-test demo in
`quick/spike/plain` the whole thing takes about 1.5 minutes (97 to 100 s in six runs); larger suites take longer.

## Options

`safety-gate quick --help` prints:

```text
Safety Gate Quick Mode (preview)

Usage: safety-gate quick [options] [-- <extra playwright test arguments>]

Runs your Playwright suite once as a baseline, then reruns the tests that use each JSON API endpoint with one
automatic fault in that endpoint's answers (a changed number, a dropped array item, HTTP 500), and reports which
tests notice. Your test files and config are not changed.

Options:
  --config <file>     Playwright config (default: playwright.config.{ts,js,mts,mjs,cts,cjs} in this folder)
  --max-runs <n>      Playwright runs at most, baseline and clean rerun included; 3 or more (default: 12)
  --out <dir>         Where the report, run logs and test artifacts go (default: ./safety-gate-quick)
  --keep-reporters    Also run the reporters from your config (by default only Quick Mode's run, so your report
                      files are not written; with this flag, files they write, such as JUnit, are overwritten)
  --baseline-only     Run the baseline and write the attribution data, without faults
  --attribution <s>   window | latest-started (default: latest-started)
  --margin <ms>       Requests this close to a test boundary stay unattributed (default: 10)
  --verbose           While the runs go on, print every test's result, not only weakness candidates
  -h, --help          Show this help

After --, --reporter, --config/-c and --retries are refused: Quick Mode sets them itself.
```

- Anything after `--` goes to `playwright test` unchanged (for example `-- --grep @smoke` or `-- --workers=2`),
  except `--reporter`, `--config`/`-c` and `--retries`, which Quick Mode refuses: they would replace its reporter,
  its proxy config or its single attempt per test.
- `--out` must be a new or empty folder, or one Quick Mode created before (it writes a `.safety-gate-quick` marker
  file there). Each run deletes and rewrites `runs/` in that folder, so a folder with other files is refused.
- `--max-runs` counts the baseline, the fault runs and the clean rerun, so it must be at least 3. Fault runs that
  don't fit are listed in the report under "Fault runs not done". Every endpoint gets its first fault before any gets
  a second one.
- `--verbose` changes only the console while the runs go on: it prints every result of every fault run (with
  failures as `FAILED (to confirm)`) and how many answers each run changed. The final summary, `report.md` and
  `report.json` are the same with or without it.
- `--attribution` and `--margin` change how requests are matched to tests (see [Preview
  limitations](#preview-limitations)). Leave them at their defaults unless you are investigating attribution.

## Exit codes

Exit codes: `0` report written, `1` internal error, `2` setup error (no config, Playwright not installed or older than
1.56, the baseline did not start), `130` interrupted (Ctrl+C, SIGINT), `143` terminated (SIGTERM).

`0` does not mean no weakness was found: Quick Mode exits with `0` whenever it writes the report, weakness candidates
or not. It is a screening tool, not a CI gate.

## Reading the results

The outcome table is in [README.md](README.md#reading-the-results).

Two of its outcomes in more detail:

- `WEAKNESS_CANDIDATE`: open the test and decide whether it should have noticed. If the changed value matters to what
  the test is about (a price, a count, an error state), add an assertion for it. If it doesn't, ignore it.
- `INCONCLUSIVE`: the evidence column says which of these it was: the fault had nothing to change in this test's
  answers (for example an empty list for `drop-item`), the changed answer arrived too close to the start or end of a
  test to say which test it belonged to, the test sent no request Quick Mode could see, or the test also failed in a
  clean rerun (flaky). A flaky test should be fixed first.

Each result is one (test, fault run) pair. The faults are:

- `change-number`: the first number in the answer that is not an id is doubled (0 becomes 1).
- `drop-item`: the last item of the first non-empty array is removed.
- `http-500`: the request never reaches your server; the proxy answers with HTTP 500.

A test is DETECTED or a WEAKNESS_CANDIDATE only if a changed answer was matched to *that* test, not just delivered
somewhere in the run.

**Why there is no ACCEPT.** The full Safety Gate in this repository can approve ("ACCEPT") a repaired test because it
checks the test against known requirements and evidence of what the test actually observed. Quick Mode has none of
that for your project: it only sees that a test passed or failed after an answer changed. So it never says a test is
good, only which tests to look at.

**"R2, R3 and R6 unsupported".** These are rules of the full gate that need evidence an ordinary project does not
have: R2 checks skip and defect claims against requirement probes, R3 uses the gate's protected checks that record
what a test observed, and R6 replays a real defect, which needs a defective build of your app. Quick Mode does not
run them, and does not count them as passed. R4 (stability) is covered only in part, by the clean rerun, and R5
(fault challenge) is replaced by the generic faults above.

## A real example

The demo shop in `quick/spike/plain` (this repository's demo app, run by an ordinary Playwright config) has 6 tests,
one of them marked `test.fail()`. One of them:

```ts
test('checkout confirms the order', async ({ page }) => {
  await page.getByRole('button', { name: 'Add Planner to cart' }).click();
  await page.locator('input[name=email]').fill('buyer@example.com');
  await page.getByRole('button', { name: 'Place order' }).click();
  await expect(page.getByRole('status')).toHaveText('Order confirmed');
});
```

From one run's `report.md`:

```markdown
- Baseline: 5/6 tests passed (0 skipped, 1 failed as expected by test.fail())
- Intercepted: 18 requests, 12 JSON API answers on 3 endpoints; 18 attributed to a test, 0 unattributed
- Fault runs: 7 done, 0 skipped over --max-runs
- WEAKNESS_CANDIDATE: 15
- DETECTED (assertion): 8
- DETECTED (timeout): 3
- NOT_EXERCISED: 9 (test, fault run) pairs where, in the baseline, the test sent no request to that endpoint; ...

### change-number on `POST http://127.0.0.1:4182/api/quote`: 2 tests still passed

First change seen: $.totalCents 1200 → 2400

- [chromium] shop.spec.ts:21 › checkout confirms the order
- [chromium] shop.spec.ts:28 › checkout rejects an invalid email

| Outcome | Test | Endpoint | Fault | Evidence |
| --- | --- | --- | --- | --- |
| DETECTED (assertion) | [chromium] shop.spec.ts:14 › cart total adds up the products | `POST http://127.0.0.1:4182/api/quote` | change-number | $.totalCents 1800 → 3600; failed: Error: expect(locator).toHaveText(expected) failed |
```

The cart shows the total from `POST /api/quote`, so with the fault the shopper sees $24.00 for a $12.00 planner.
"checkout confirms the order" checks only the confirmation message, so it passes anyway; "cart total adds up the
products" checks the total, so it fails. Whether the checkout test should also check the total is for the team to
decide.

The demo gave the same counts in six runs. In other suites the INCONCLUSIVE and NOT_EXERCISED counts (and how many
requests are unattributed) can vary slightly from run to run: a request that arrives within a few milliseconds of a
test's start or end is left unattributed, and which requests do depends on timing. Read the numbers above as an
example, not as exact expected values.

## Where the output goes

Everything Quick Mode writes goes to `safety-gate-quick/` in the folder you run it from (or `--out`):

```text
safety-gate-quick/
  .safety-gate-quick marks the folder as Quick Mode's own
  report.md          the report
  report.json        every result, NOT_EXERCISED pairs included, plus warnings and run times
  attribution.json   every request of the baseline and the test it was matched to
  runs/<run>/        per Playwright run: playwright.log, requests.jsonl, lifecycle.jsonl, test-list.txt, test-results/
```

Your own outputs are not touched: test artifacts go to `safety-gate-quick/runs/<run>/test-results`, never to your
`test-results/`. Only Quick Mode's own reporters run, so `playwright-report/`, JUnit and other report files are not
written (unless you pass `--keep-reporters`). Missing snapshots are not written either. This was checked on the
demo: every file its own Playwright run had written to `test-results/` and `playwright-report/` had the same size,
timestamp and hash before and after a Quick Mode run.

Two other files exist only while Quick Mode runs:

- `.safety-gate-quick-<pid>.config.*` next to your config. It imports your config and adds the proxy and Quick
  Mode's reporter. It is deleted when Quick Mode exits.
- `<temp folder>/safety-gate-quick/<pid>.json`: the processes Quick Mode started, so that a later run can find them
  if this one is killed.

Your tests run once for the baseline and again in each fault run, so anything they do to their own backend (seeding,
creating records) happens that often too.

## What `runs/` may contain

The report contains no headers, cookies or request bodies, and no response bodies beyond this: a changed number is
shown with its old and new value, and a removed array item by its field names only. URLs have their query values
replaced by `…`. The first line of a failing test's error message (up to 160 characters) is shown as evidence, and it
can quote what the page showed, so read the report before you share it. `runs/` holds Playwright's own output, which
Quick Mode does not filter: test error messages (which can quote page text), page snapshots of failed tests
(`error-context.md`), and whatever your config records, such as screenshots, videos and traces. A trace contains every
request with its headers and cookies, `Authorization` included. Treat `runs/` like your own `test-results/`.

## Preview limitations

- **Chromium only.** Projects that run Firefox or WebKit are left out of every run. The console and the report name
  them under "Projects not run", and their tests get no result at all (never NOT_EXERCISED). A config that runs only
  a non-Chromium browser stops with an error.
- **Matching requests to tests is approximate when tests run in parallel.** Each Playwright worker gets its own proxy
  port, and a request belongs to the test that started last in its worker before the request arrived. Requests
  within 10 ms of the start or end of a test are left unmatched. In a check with 22 requests that name their test
  (2 workers, `beforeAll` hooks, fixtures), 16 were matched correctly, 1 wrongly and 5 left unmatched. The wrong one
  was a late request from a page shared between tests through `beforeAll`: it arrived while the next test was
  running, and timing cannot tell them apart.
- **Unmatched requests make the affected outcome INCONCLUSIVE.** A changed answer near a test boundary makes the tests
  it may belong to INCONCLUSIVE. A test with no matched request in the baseline is INCONCLUSIVE, not NOT_EXERCISED.
- **Not intercepted:** answers a service worker serves from its cache, answers mocked with `page.route()`, and
  requests sent outside the browser (the `request` fixture, `fetch` in Node hooks). Faults cannot reach them.
- **Faults are generic.** Quick Mode knows nothing about your requirements, so each WEAKNESS_CANDIDATE needs a person to
  judge whether the test should have noticed. `change-number` and `drop-item` forward the request, so writes still
  happen; only `http-500` stops the request.
- **Leftover processes after a hard kill.** On normal exit and on Ctrl+C, Quick Mode stops everything it started: the
  Playwright runner, its workers, the browsers and the webServer from your config. A server that was already running
  and that Playwright reused (`reuseExistingServer`) is not stopped. If Quick Mode is killed hard (Task Manager,
  `kill -9`, closing the terminal), it cannot clean up; the next run lists what is left (see
  [Troubleshooting](#troubleshooting)).
- **Findings come per fault run.** The first finding appears when the first fault run ends. Fault runs go smallest
  first (fewest tests rerun), but in a suite where every endpoint is used by many tests the first run still takes a
  while.
- **Test data may be left behind.** Faults can stop your tests' own cleanup (for example, a failed DELETE), so test
  data may be left behind. Run Quick Mode against a local or disposable environment, never a shared one.
- **Your config's proxy is replaced.** A `proxy` set in your Playwright config (for example a corporate proxy) is
  replaced by Quick Mode's own, and Quick Mode's proxy connects to every host directly. Behind a corporate proxy,
  requests to external hosts may therefore fail.
- **Not a CI gate.** Quick Mode exits with `0` even when it finds weakness candidates: it is a screening tool, and
  each candidate needs a person to judge it.
- **Not supported:** a `proxy` already set in your config (Quick Mode replaces it, see above), remote browsers
  (`connectOptions`), more workers than `max(16, number of CPUs)`, and Playwright versions older than 1.56 (no
  `--test-list`).
  Retries are turned off during Quick Mode runs.
- **Platforms:** tested on Windows 11. This repository's GitHub workflow runs it on Ubuntu; macOS is untested.

## Troubleshooting

**"running scripts is disabled on this system"** (Windows PowerShell). PowerShell refuses to run `npx.ps1`. Use
`npx.cmd` instead of `npx`, or run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` once.

**"Ok to proceed?"** npm asks this before it downloads a package that `npx` runs for the first time. The commands on
this page pass `-y`, which answers yes.

**Warnings about install scripts for esbuild.** During install, npm may print warnings about install scripts for
esbuild (used by tsx). They are harmless; Quick Mode runs without them.

**More detail while it runs.** By default the console shows one line per fault run and the weakness candidates. Add
`--verbose` to see every test's result as each fault run ends.

**"NO REQUESTS WERE INTERCEPTED"** (or "No JSON API answers were intercepted"). The browser did not send API calls
through Quick Mode's proxy, so no fault could be delivered. Check that:

- the tests run in Chromium launched by Playwright (not `connectOptions` or a CDP connection to a running browser);
- your app calls the API from the browser, not from its server during rendering;
- the API answers are not mocked with `page.route()` or served by a service worker;
- the answers have a JSON `content-type`.

Open `safety-gate-quick/runs/baseline/requests.jsonl` to see what the proxy did see.

**Leftover processes.** If a Quick Mode run was killed hard, the next run prints something like:

```text
A Quick Mode run that was killed (PID 21168, started 12/3/2026, 10:25:36 PM) left 1 process(es) running:
  PID 15572   node  --import tsx ../../../demo-app/server.ts
  Quick Mode does not stop them, in case you still need them. To stop them:
    taskkill /F /PID 15572
```

Run the printed command (`taskkill /F /PID ...` on Windows, `kill -9 ...` on Linux and macOS). Quick Mode lists only
processes it started itself, checked by start time, so the command does not touch anything else. It also removes a
temporary config left next to your config by the killed run.

**Ctrl+C on Windows.** Press Ctrl+C **once** and wait. Quick Mode prints "SIGINT received, cleaning up", stops
Playwright, the browsers and the webServer, removes the temporary config, and exits; this takes a few seconds.
Pressing again or closing the window during that time can interrupt the cleanup. In one of the test runs Quick Mode
did not react to Ctrl+C at all; if that happens, close the window, and the next run will list anything left behind.

**Flaky tests.** A test that failed in the baseline is listed under "Not judged". A test marked `test.fail()` that
failed as expected is listed under "Not scored (marked test.fail)" and is not rerun with faults. A test that failed
under a fault is run once more without any fault; if it fails again, its result is INCONCLUSIVE ("the baseline is not
stable"), not DETECTED. Retries are off during Quick Mode runs, so a test that passes only on retry will show up this
way. Fix the flakiness, or leave such tests out with `-- --grep-invert <pattern>`.

**"Removed a temporary config left by a Quick Mode run that was killed"** is informational: the file was left by a
run that could not clean up, and has been deleted.

## Feedback

This is a preview, and reports from real projects are what decide its next steps. Please
[open a GitHub issue](https://github.com/Yevhen-Bozhenko/self-healing-test-safety-gate/issues/new) with:

- how long it took from starting to a first result, and anything that slowed the setup;
- whether the results made sense for your tests (which weakness candidates were real, which were noise);
- anything that broke: the console output, and `safety-gate-quick/report.md` or the relevant `runs/<run>/playwright.log`
  if you can share them (remove anything confidential first).
