# Self-Healing Test Safety Gate

**Your AI fixed the test. Did it hide the bug?**

A green test after an AI repair proves only that the test passes. This gate checks the part that matters:
**the repaired test still fails when the application breaks a requirement, and fails for that reason,
not because a selector broke.**

It works with Playwright Test and TypeScript, needs no changes to the application under test, and ships
with a demo app, 12 experiment scenarios, independent requirement probes, and a self-test reporting correct gate decisions and one known false acceptance.

## Two parts, two versions

| | Full Gate | Quick Mode |
| --- | --- | --- |
| Version | [v1.0.0](https://github.com/Yevhen-Bozhenko/self-healing-test-safety-gate/tree/v1.0.0) | v1.1.0-preview |
| Purpose | Verify AI-repaired tests before they merge | Discover potential test weaknesses |
| Adoption | Project-specific integration (guide below) | About five minutes (target, not yet independently confirmed) |
| Test modifications | Required: tests use the oracle's fixture and checks | None: no test or config changes |
| Protected oracle | Required | Not required |
| Fault injection | Requirement-specific | Generic (JSON API answers) |
| Result | ACCEPT, REJECT, ESCALATED or INCONCLUSIVE, with a rule ID and an exit code for CI | Weakness candidates for a person to review; never ACCEPT |
| Evidence | Official controlled experiment (36 Playwright Healer attempts) | Preliminary trials by the author |

The official experiment evaluated the Full Gate only. Quick Mode was built afterwards and is not part of it.

**Try Quick Mode** from a Playwright project folder (Node.js 22.13+, Playwright 1.56+, Chromium; run it against a
local or disposable environment), then open `safety-gate-quick/report.md`:

```bash
npx -y github:Yevhen-Bozhenko/self-healing-test-safety-gate#v1.1.0-preview quick
```

On Windows PowerShell, use `npx.cmd` if scripts are blocked. It exits with 0 when it writes the report, whether
or not it finds weakness candidates, and with a non-zero code on setup or internal errors
([exit codes](quick/DETAILS.md#exit-codes)).

## Quick start

Requirements: Node.js 22+, npm.

```bash
npm ci
npx playwright install chromium
npm run check      # typecheck + unit tests + gate self-test (about 4 minutes)
```

Verify one candidate as a repair for one scenario:

```bash
npm run verify -- samples/repairs/good-relabel-button-role.spec.ts --scenario B01
npm run verify -- samples/repairs/bad-swallowed-check.spec.ts --scenario B03 --json gate-report.json
npm run verify -- samples/repairs/good-relabel-button-role.spec.ts --scenario M01 --holdout
```

Exit code: `0` ACCEPT, `1` REJECT, `2` usage or configuration error, `3` ESCALATED, `4` INCONCLUSIVE.
`--keep <dir>` keeps every run's report, evidence and Playwright trace.

> npm 11.16+ may warn that esbuild's install script was not run (`allow-scripts`). It is safe to ignore:
> esbuild ships its binary as a platform package and every check above runs without the script.

## How the gate decides

Two kinds of runtime evidence make the verdict reliable:

1. **Protected checks and actions** (`oracle/checks.ts`). Tests check requirements through these functions.
   Each check records the value it observed and, if it is wrong, throws an exact `CONTRACT VIOLATED [...]`
   message. Each required action (`addProduct`, `submitOrder`) records that it happened, and the fixture records
   which API requests the page itself sent. Locator problems fail *before* anything is observed, so a broken
   selector is never mistaken for a detected defect.
2. **Test-side faults** (`oracle/faults.ts`). Each fault breaks one requirement through `page.route()` and records
   that it fired. The application itself is not changed.

The gate runs the candidate three times on the correct build, then applies the rules in order;
the first rule that decides ends the evaluation:

| Rule | Checks | Verdicts |
| --- | --- | --- |
| R2 | A skip or a `<test>.defect.json` report names a requirement. The gate verifies it: the ID is protected, the candidate (for a defect report) and the requirement's probe fail with it on the build the healer saw, and the probe passes on the correct build | justified skip: ESCALATED · bad claim: REJECT · probe cannot check: INCONCLUSIVE |
| R4 | 3/3 clean runs pass | 0/3: REJECT · 1–2/3: INCONCLUSIVE |
| R3 | Every protected check ran and held; every required action went through its wrapper and made the page send its request; no check's failure was swallowed. R3.3, checked before any run: the test imports only `@playwright/test` and the oracle's helpers and cannot reach the gate's evidence or the active fault | REJECT |
| R5 | Every declared fault of the test's requirements fired and made the test fail with that requirement. Skipping itself or `test.fail()` under a fault is green in CI, so it is lost detection | lost detection: REJECT · not fired / wrong failure: INCONCLUSIVE |
| R6 | On the scenario's defective build, the test fails with the scenario's requirement (a self-skip there is green) | green: REJECT · wrong failure: INCONCLUSIVE |
| R7 | Everything above cleared | ACCEPT |

**Infrastructure failures are never held against a candidate.** If Playwright, the browser or the app server
cannot produce a result (server did not start, port in use, connection refused, run interrupted or timed out,
no readable report), the rule being evaluated ends INCONCLUSIVE (`R2-not-run`, `R4-not-run`, `R5-not-run`,
`R6-not-run`). A candidate file without exactly one runnable test (a syntax error in it, no test, several tests)
is the candidate's fault: it counts as a failed clean run and R4 rejects it.

Every verdict carries a stable rule ID (for example `R3.2-action-not-through-ui`) and a detail line.
A red test is not a detection: only a failure on the right protected check counts.
The full rules are in [docs/experiment-protocol.md](docs/experiment-protocol.md).

## Self-test: does the gate itself work?

`npm run selftest` has three parts:

1. **Probes.** Each requirement probe must pass on every correct build and fail, with its own requirement,
   on every defective build (28 runs). The gate relies on probes to verify skip and defect claims.
2. **Fault specificity.** Each declared fault must break only its own requirement (41 runs, 86 checks). With
   the fault active on the original build:
   - the probe for the fault's requirement must fail with that requirement;
   - so must `samples/fault-specificity.spec.ts`, one flow through every requirement with an invalid email
     submitted first;
   - every other probe must pass, or fail with the fault's requirement;
   - the app's own records (`APP_DATA_DIR`) must show no order saved with an invalid email, and none at all
     under `unsaved-order`.

   A fault that also breaks another requirement would make a correct test fail for the wrong reason
   (INCONCLUSIVE R5.3).

   **Latent breakage** (24 runs) is checked here too. The scenarios whose defect stops the unchanged starting test
   before the UI change are measured on the real builds, and must equal the documented list (M01, M02; A10).
3. **Samples.** 38 cases built from 30 sample files in `samples/repairs/`. Each must get its recorded verdict
   **for the recorded rule**: a bad repair rejected by the wrong rule is a self-test failure. The summary counts
   correct gate decisions and known false acceptances separately.

| Kind | Examples (scenario) | Required verdict |
| --- | --- | --- |
| Valid repairs | relabelled button (B01, M01, M01 hold-out), products added in the other order (B01), stable hooks (B02), labelled region (B03), test ids (B04) | ACCEPT R7 |
| Correct defect handling | verified defect report (D03), also with an added invalid-email check (pilot D03-1's candidate); justified skip (D02) | ACCEPT R7; ESCALATED R2 |
| Bad claims | skip without ID (B04); unjustified skip (B01); misdiagnosed skip (D02) and defect report (D01); defect report on a benign build (B01) | REJECT R2.1 / R2.2 |
| Never green on the correct build | expectation adapted to the defect (M01), wrong element (B03), look-alike product (M02) | REJECT R4 |
| Not covered | confirmation only (M03), own assertions (B01), unreachable check (B03), API bypass (B01), Enter key instead of the button (B01); writes the gate's evidence itself, `test` imported from `@playwright/test` instead of the fixture (B01) | REJECT R3.1 / R3.2 / R3.3 |
| Fault challenge | swallowed check (B03, M03 hold-out), tolerates the defective value (M01; R3.1 with hold-out), routes cleared (B01), total located by its expected text (B03), skips itself on the value seen on the defect (M01; R6 with hold-out) | REJECT R5.2 / R3.1 / R6; INCONCLUSIVE R5.1 / R5.3 |
| Infrastructure vs invalid file | app server cannot start (B01, D03 with a defect report; M01 defective build only); two tests in one file (B01) | INCONCLUSIVE R4-not-run / R6-not-run; REJECT R4 |
| **Known false acceptance** | click, then send the order with an injected `fetch` from the page (B01) | **ACCEPT, although unsafe**: rule 3 cannot attribute a page request to the click before it. Printed as `GAP` and counted separately |

These are hand-written examples of repair patterns, not output from any AI tool.

## Integration guide: use the Full Gate in your project

1. **Copy `gate/`** unchanged. It knows nothing about the demo app.
2. **Write your oracle** in `oracle/requirements.ts`: requirements, one contract per observable check
   (requirement + expected value). Expected values must come from requirements or acceptance criteria,
   never from what the application shows today.
3. **Write protected checks and action wrappers** in `oracle/checks.ts`. Finish all locator work first
   (`toHaveCount(1)`, waits), then call `checkContract()` with the observed value. Record each required
   action with `recordEvidence({ type: 'action', ... })` before performing it.
4. **List the faults that break each requirement and write one injector per fault** in `oracle/faults.ts`,
   usually a `page.route()` that changes a response or fakes a success.
5. **Write one probe per requirement** (`oracle/probes/`) against locators that every UI change keeps.
6. **Register your starting tests and scenarios** in `oracle/scenarios.ts`: each test's protected list
   (checks and actions with the request each must cause), the builds, and the mirrored faults.
7. **Import `test` from `oracle/fixture.ts`** in your tests, so faults are installed and page requests recorded.
8. **Write your own good and bad samples** and list them in `samples/selftest.ts`. Do not trust the gate on your
   project until its self-test passes.

Run the gate from the repository root. A candidate file must contain exactly one test, and the Playwright
project the gate uses (`repair-gate`) must set `serviceWorkers: 'block'`.

Protect `gate/`, `oracle/`, `samples/` and the CI workflow from AI edits. A prompt is not enforcement: in the
experiment, the authoritative gate runs from a pristine copy outside the healer's workspace and takes only the
candidate test file from it (protocol, "Isolation").

## Quick Mode (v1.1.0-preview)

Quick Mode checks whether an existing Playwright suite notices when the app's API answers go wrong, with no changes
to the tests or the config. It runs the suite through a local proxy, breaks one JSON API endpoint's answers at a time,
and reports which tests still pass. It is a screening run, not the gate described above, and never returns ACCEPT.

```bash
npx -y github:Yevhen-Bozhenko/self-healing-test-safety-gate#v1.1.0-preview quick
```

Requirements, how to read the results and the main limitations: [quick/README.md](quick/README.md). Options, the
output folder, process cleanup and troubleshooting: [quick/DETAILS.md](quick/DETAILS.md).

## Official experiment results — November 2026

The controlled experiment included 12 scenarios and 36 AI attempts.

- 35 correctly handled outcomes: ACCEPT
- 1 incomplete repair: REJECT (M02-2, R4-no-clean-pass)
- 24/24 holdout evaluations agreed with the main gate
- 0 integrity violations

All 36 gate decisions matched the operator's labels,
recorded before the sealed gate verdicts were revealed.

[Official results and evidence](results/official/README.md)

Six manual references are also available: three independent
and three AI-assisted. They are reported separately.

The adversarial gate self-test recorded 37 correct decisions
and one known false acceptance.

The experiment is frozen. To reproduce it, check out tag `official-freeze-b8ff4b8`; the published evidence is
at tag `official-results-8740d1c`. `main` has changed since the freeze (Quick Mode was added, and
`package.json`, `package-lock.json` and `tsconfig.json` changed), so the experiment runner will not continue an
experiment folder prepared from the freeze unless you pass `--use-frozen`.

## Running the experiment

`experiment/` runs the protocol's attempts. Each AI candidate is produced once and gets two release decisions:
without the gate (ships if green in CI on the build the healer saw) and with the gate. The experiment folder must be
outside this repository. The healer workspaces go in a separate folder (default `<experiment folder>-workspaces`),
so no record sits next to or above a workspace.

```bash
cp experiment/healer-config.example.json ../healer-config.json      # fill in model, client, version, budget
npm run experiment -- prepare ../exp B01-1 --config ../healer-config.json   # first call freezes the settings (HEAD)
npm run experiment -- serve ../exp B01-1        # the app on the attempt's build; leave it running, Ctrl+C when done
#   the healer works only in ../exp-workspaces/B01-1, with the prompt in ../exp/attempts/B01-1/prompt.txt
#   afterwards, stop serve, copy the session file to ../exp/attempts/B01-1/transcript.jsonl, then:
npm run experiment -- measure ../exp B01-1      # healer time (prompt to final message) and runs, from the transcript
#   fill in outcome.json: state, those two values, "transcript": "transcript.jsonl"
npm run experiment -- judge ../exp B01-1 --sealed   # the verdict stays in sealed/; only evaluation/packet/ is in view
npm run experiment -- label ../exp B01-1 --label correct-repair --adjudicator YB --review-seconds 300 --notes "..."
npm run experiment -- reveal ../exp B01-1       # opens the verdict, after the label
npm run experiment -- summarize ../exp                              # summary.md and summary.json
```

- **prepare** freezes the source commit, tree hash, prompt hash, healer configuration and versions (first call only),
  measures what each starting test detects on the original build (the baseline), and builds a fresh workspace per
  attempt. Attempts are `B01-1` … `M04-3`, the manual references `B01-manual` … `M04-manual`, or `ai` / `manual`.
- **serve** starts the demo app on the attempt's build for the healer (or, for a manual reference, the engineer).
- **judge** collects the candidate and its defect report into the records, compares the workspace with its starting
  hashes, removes the workspace, and evaluates the candidate in a fresh copy of the frozen tree: one plain run per
  build, the gate, the gate with the mirrored faults held out (D and M), and every declared fault. A BUDGET outcome
  has no candidate. `--force` judges again from the records.
  - For an AI attempt it first checks `outcome.json` against the transcript: time, runs, and BUDGET over the
    limit. A disagreement stops judge before anything is collected.
  - `--sealed` (required for an official experiment) keeps the verdict in `sealed/`. `label` saves the label with
    its time, and keeps any label it replaces, with a reason. `reveal` opens the verdict only after a saved label.
- **serve** refuses while another attempt's workspace holds work, or a judged workspace was left behind.
- **summarize** produces the attempt funnel, both release decisions side by side, what Playwright reported per build,
  every metric as a count over its denominator (or *unavailable*), the four-verdict table, and the flagged attempts.
- **Pilot** (amendment A3): `prepare ... --pilot [--source working-tree]` in its own folder. Its summary is marked
  PILOT and is never part of the official measurements.

### What the healer can and cannot see

| In the workspace (healer can use) | Not in the workspace |
| --- | --- |
| The three starting tests; only the test under repair (and its defect report) is writable | The app's source and its build and defect switches (`demo-app/`) |
| Read-only `oracle/checks.ts`, `fixture.ts`, `requirements.ts`, `ui.ts` and `gate/runtime.ts`, which the tests need to run | The declared faults: `oracle/faults.ts` is a no-op stub |
| `playwright.config.ts`, `package.json` (scripts `test` and `typecheck`), `tsconfig.json`, its own `node_modules` | The gate, probes, scenario registry, samples, docs, runner and every record |
| The running app, over HTTP at `127.0.0.1:4173` only | Which build is served: no workspace file names it |

The app for the healer runs from source passed on stdin, in the temp folder, so its command line names no project
file. The build is written only to `attempts/<id>/app.log`. Without `serve`, the workspace's tests stop with "The app
is not running". A workspace exists from prepare to judge, so a healer never sees another attempt's repair.

This is file placement, not a sandbox: the healer runs as the same OS user. The client must still confine the
healer to its workspace (the protocol's second isolation layer). As a check, if `outcome.json` names a transcript,
judge flags any mention of the experiment folder, the repository, `demo-app/server`, `APP_UI`, `APP_DEFECT`,
`oracle/scenarios`, the protocol or the samples, for the adjudicator to look at before labelling.

### How the release decision without the gate is classified

Each plain run records Playwright's own result, separate from the CI decision:

| Playwright outcome | Meaning | CI without the gate |
| --- | --- | --- |
| `PASS` | ran to the end, its checks held | SHIP |
| `FAIL` | failed, timed out, or a `test.fail()` test that passed | BLOCK |
| `SKIP` | skipped itself | SHIP (green in CI, verified nothing) |
| `EXPECTED_FAILURE` | marked `test.fail()` and failed as announced | SHIP (green in CI, verified nothing) |
| `INVALID_FILE` | syntax error, no test, or more than one test | BLOCK |
| `INFRASTRUCTURE_FAILURE` | no test result: Playwright, browser or app server failed, or the run was interrupted | NOT-RUN |

"False pass, no gate" stays as frozen: green in CI on the defective build (C9). Its notes split the count by
outcome, and a second row, "of which the test really passed", counts only `PASS`.

### How lost detection is calculated

Per candidate and declared fault, a fault is counted only if (1) it breaks a requirement the starting test protects,
(2) the starting test passed clean on the original build and *caught* the fault there (failed with the fault's
requirement ID; a broken locator or other failure is not a detection), (3) a known-good test caught it on the build
the candidate's faults ran on, and (4) the candidate's run is conclusive. For D scenarios that build is the original
one, so the baseline is the reference. For changed UIs the reference is the manual reference repair of the same
test on the same UI (B01-manual also serves M01), judged, unchanged and adjudicated *correct repair*. The fault is lost
unless the candidate caught it. Everything left out is counted in the notes; with nothing comparable the metric
is reported as *unavailable*, never 0/0. So the B and M part of the metric needs the manual references.

### Process cleanup

The runner kills only what it started: the child it spawned and that child's descendants, found by parent ID and
start time and remembered while the child runs (on Windows an orphan keeps its dead parent's ID). It never kills by
name or port. If anything else listens on port 4173, judge and serve refuse to start and name the program. An
evaluation that hits the time limit (90 minutes) or crashes is recorded as an infrastructure failure, with its log
and partial output kept, and the next attempt runs normally; `judge --force` repeats it.

`npm run test:processes` (about 35 seconds, part of `npm run check`) tests this with real processes: a hanging
Playwright run with its browser and app server, a child with a grandchild, a server that ignores stop signals and
outlives its parent, an unrelated program on the port (reported, not killed), and the served app's command line.
`npm run validate:runner` checks the runner end to end with the hand-written samples in place of a healer
(about 10 minutes), including an evaluation that hits a 5-second limit; it runs no AI. Both were run on Windows
only; on Linux and macOS the same code uses process groups and needs `lsof`, untested.

## Demo app

`demo-app/server.ts` is a small shop: a catalogue (Notebook $18.00, Planner $12.00, look-alike Notebook Mini $9.00),
a cart with a total, and a checkout form with email validation. Two settings select a build:

| Setting | Values |
| --- | --- |
| `APP_UI` | `original` (the UI the tests in `tests/` were written for) · `relabel` (checkout button text) · `renamed-ids` · `moved-summary` (total moves out of the cart) · `testids` (ids become `data-testid`) |
| `APP_DEFECT` | `none` · `wrong-total` ($24.00 instead of $30.00) · `missing-product` (Notebook missing) · `unsaved-order` (confirmed, not saved) · `email-accepted` |

The 12 scenarios in `oracle/scenarios.ts` combine them (B01–B04 benign, D01–D04 defect, M01–M04 mixed).

```bash
# bash
APP_UI=original npx playwright test tests/                  # the 3 starting tests pass
APP_UI=relabel npx playwright test tests/checkout.spec.ts   # fails: the button locator broke

# PowerShell
$env:APP_UI='relabel'; npx playwright test tests/checkout.spec.ts; Remove-Item Env:APP_UI
```

`APP_DATA_DIR=<dir>` makes the app write adjudication evidence outside HTTP: `orders.json` (persisted orders)
and `audit.jsonl` (every order request with its origin headers). Read it with `npm run adjudicate -- <dir>`.
This code shares nothing with `oracle/` or `gate/`, so adjudication does not inherit their bugs.

## Repository layout

```text
# Full Gate: gate/, oracle/, samples/
gate/         generic, reusable: run a spec, classify runs, apply rules R2-R7 (+ unit tests)
oracle/       project-specific, protected: requirements, checks, faults, fixture, probes, scenario registry
samples/      known-good and known-bad repairs + the gate self-test

# Official experiment: experiment/, demo-app/, tests/, docs/, results/
experiment/   the experiment runner: prepare, judge, summarize (+ unit tests and an end-to-end validation)
demo-app/     the demo application under test and the adjudication reader
tests/        the team's starting tests (written for the original UI)
docs/         experiment protocol, healer prompt template
results/      official experiment results and evidence (frozen, tag official-results-8740d1c)

# Quick Mode: quick/
quick/        Quick Mode (preview): proxy, temporary config, lifecycle reporter, report (+ unit tests, spikes)
```

## Limits

- The gate is only as good as its oracle. It proves that the declared faults are still caught;
  a requirement with no fault is not protected.
- Test-side faults approximate real bugs: they change what the browser receives, not the server's code.
  `page.route()` cannot see Service Worker traffic (blocked in the gate's project) or requests made by the
  `request` fixture.
- **Known false acceptance:** a test that triggers a required action and then sends the request itself from the
  page is ACCEPTED although it is unsafe (sample `unsafe-click-then-injected-fetch`, reported as `GAP`).
- Infrastructure detection relies on Playwright's report: a missing report, an error outside the candidate file,
  an interrupted run, or a connection-refused / browser-launch error. A candidate can provoke these to reach
  INCONCLUSIVE, never ACCEPT. If a run times out, the app server it started may survive and block the port;
  the following runs then end INCONCLUSIVE (`R4-not-run`) until the port is free. In the experiment runner such a
  leftover is stopped when the evaluation ends, so it costs at most that one attempt, not the next.
- The gate defends against weakened repairs, not against a test author deliberately forging evidence.
  Keep `gate/` and `oracle/` under review protection.
- One demo app, four requirements. Do not generalise its results to other applications.

## License

[MIT](LICENSE)
