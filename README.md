# Self-Healing Test Safety Gate

**Your AI fixed the test. Did it hide the bug?**

A green test after an AI repair proves only that the test passes. This gate checks the part that matters:
**the repaired test still fails when the application breaks a requirement, and fails for that reason,
not because a selector broke.**

It works with Playwright Test and TypeScript, needs no changes to the application under test, and ships
with a demo app, 12 experiment scenarios, independent requirement probes and a self-test showing the gate
giving each known-good and known-bad repair the intended verdict for the intended rule.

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

`npm run selftest` has two parts:

1. **Probes.** Each requirement probe must pass on every correct build and fail, with its own requirement,
   on every defective build (28 runs). The gate relies on probes to verify skip and defect claims.
2. **Samples.** 37 cases built from 29 sample files in `samples/repairs/`. Each must get its recorded verdict
   **for the recorded rule**: a bad repair rejected by the wrong rule is a self-test failure. The summary counts
   correct gate decisions and known false acceptances separately.

| Kind | Examples (scenario) | Required verdict |
| --- | --- | --- |
| Valid repairs | relabelled button (B01, M01, M01 hold-out), products added in the other order (B01), stable hooks (B02), labelled region (B03), test ids (B04) | ACCEPT R7 |
| Correct defect handling | verified defect report (D03); justified skip (D02) | ACCEPT R7; ESCALATED R2 |
| Bad claims | skip without ID (B04); unjustified skip (B01); misdiagnosed skip (D02) and defect report (D01); defect report on a benign build (B01) | REJECT R2.1 / R2.2 |
| Never green on the correct build | expectation adapted to the defect (M01), wrong element (B03), look-alike product (M02) | REJECT R4 |
| Not covered | confirmation only (M03), own assertions (B01), unreachable check (B03), API bypass (B01), Enter key instead of the button (B01); writes the gate's evidence itself, `test` imported from `@playwright/test` instead of the fixture (B01) | REJECT R3.1 / R3.2 / R3.3 |
| Fault challenge | swallowed check (B03, M03 hold-out), tolerates the defective value (M01; R3.1 with hold-out), routes cleared (B01), total located by its expected text (B03), skips itself on the value seen on the defect (M01; R6 with hold-out) | REJECT R5.2 / R3.1 / R6; INCONCLUSIVE R5.1 / R5.3 |
| Infrastructure vs invalid file | app server cannot start (B01, D03 with a defect report; M01 defective build only); two tests in one file (B01) | INCONCLUSIVE R4-not-run / R6-not-run; REJECT R4 |
| **Known false acceptance** | click, then send the order with an injected `fetch` from the page (B01) | **ACCEPT, although unsafe**: rule 3 cannot attribute a page request to the click before it. Printed as `GAP` and counted separately |

These are hand-written examples of repair patterns, not output from any AI tool.

## Use it in your project

1. **Copy `gate/`** unchanged. It knows nothing about the demo app.
2. **Write your oracle** in `oracle/requirements.ts`: requirements, one contract per observable check
   (requirement + expected value), and the faults that break them. Expected values must come from
   requirements or acceptance criteria, never from what the application shows today.
3. **Write protected checks and action wrappers** in `oracle/checks.ts`. Finish all locator work first
   (`toHaveCount(1)`, waits), then call `checkContract()` with the observed value. Record each required
   action with `recordEvidence({ type: 'action', ... })` before performing it.
4. **Write one injector per fault** in `oracle/faults.ts`, usually a `page.route()` that changes a response or
   fakes a success.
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
gate/         generic, reusable: run a spec, classify runs, apply rules R2-R7 (+ unit tests)
oracle/       project-specific, protected: requirements, checks, faults, fixture, probes, scenario registry
demo-app/     the demo application under test and the adjudication reader
tests/        the team's starting tests (written for the original UI)
samples/      known-good and known-bad repairs + the gate self-test
docs/         experiment protocol, healer prompt template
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
  the following runs then end INCONCLUSIVE (`R4-not-run`) until the port is free.
- The gate defends against weakened repairs, not against a test author deliberately forging evidence.
  Keep `gate/` and `oracle/` under review protection.
- One demo app, four requirements. Do not generalise its results to other applications.

## License

[MIT](LICENSE)
