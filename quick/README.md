# Safety Gate Quick Mode (preview)

Quick Mode checks whether your existing Playwright tests notice when your app's API answers go wrong. It runs your
suite once through a local proxy, then changes one JSON API endpoint's answers at a time (a number doubled, an array
item dropped, an HTTP 500 error) and reruns only the tests that called that endpoint. A test that still passes is
reported as a weakness candidate for you to look at; your tests and your Playwright config are not changed.

## Requirements

- Node.js 22.13 or newer, and `@playwright/test` **1.56 or newer** installed in your project (tested with 1.60 and
  1.65). Older versions lack `--test-list`, which Quick Mode needs; it stops with a message before running anything.
- Chromium: Quick Mode runs only your Chromium projects.
- Your app's API calls must be made by the browser (fetch/XHR), over HTTP or HTTPS. Requests sent by your test code
  or by the server are not seen.

## Quick start

From your project folder (the one with `playwright.config.ts`), run this, then open `safety-gate-quick/report.md`:

```bash
npx -y github:Yevhen-Bozhenko/self-healing-test-safety-gate#feature/quick-mode quick
```

On Windows PowerShell: if you see "running scripts is disabled", use `npx.cmd` instead of `npx`, or run
`Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` once.

If your config is in another folder or has another name, add `--config path/to/playwright.config.ts`.

The 6-test demo in this repository takes about 1.5 minutes; larger suites take longer. The console prints one line
per fault run with its counts, and each weakness candidate as it is found (add `--verbose` to see every test's result).

## Reading the results

| Outcome | What it means | What to do |
| --- | --- | --- |
| `WEAKNESS_CANDIDATE` | A changed answer reached this test and it still passed. | Decide whether the test should have noticed. If the value matters (a price, a count, an error), add an assertion. |
| `DETECTED (assertion)` | A changed answer reached this test and an `expect` failed. | Nothing. It shows that the test noticed, not that it checked the right thing. |
| `DETECTED (timeout)` | The same, but the test failed only by running into its timeout. | Consider an explicit assertion so it fails fast and with a clear message. |
| `DETECTED (error)` | The same, but it failed on another error (for example a click that timed out). | As for timeout. |
| `INCONCLUSIVE` | Quick Mode can't tell: nothing to change, unclear which test the answer belonged to, no visible requests, or a flaky test. The evidence column says which. | Read the evidence. Fix flaky tests first. |
| `NOT_EXERCISED` | In the baseline run this test never called that endpoint, so it was not rerun with that fault. | Nothing. Shown as a count; every pair is listed in `report.json`. |

## Example

In the demo shop ([quick/spike/plain](spike/plain)), the test "checkout confirms the order" only checks the
confirmation message. When Quick Mode doubled the cart total in `POST /api/quote` ($12.00 shown as $24.00), the test
still passed, so it was reported as a `WEAKNESS_CANDIDATE`: a shopper could see the wrong total at checkout and this
test would not notice. The test "cart total adds up the products" caught the same fault (`DETECTED`).

## Limitations

- Chromium only: projects that run Firefox or WebKit are left out and get no result.
- Matching requests to tests is approximate when tests run in parallel, so INCONCLUSIVE and NOT_EXERCISED counts can
  vary slightly between runs.
- Answers mocked with `page.route()` or served by a service worker's cache are not seen, and remote browsers
  (`connectOptions`) are not supported.
- The faults are generic: each weakness candidate needs a person to judge it, and Quick Mode never returns ACCEPT.
- If Quick Mode is killed hard, processes it started can be left running; the next run lists them.
- Faults can stop your tests' own cleanup (for example, a failed DELETE), so test data may be left behind. Run Quick
  Mode against a local or disposable environment, never a shared one.
- A `proxy` set in your Playwright config (for example a corporate proxy) is replaced by Quick Mode's own, so requests
  to external hosts may fail behind a corporate proxy.
- Quick Mode exits with 0 even when it finds weakness candidates: it is a screening tool, not a CI gate.

**Share `report.md`, not the `runs/` folder.** The report contains your app's host names and API paths, so check it
before you share it publicly.

## Feedback

Please [open a GitHub issue](https://github.com/Yevhen-Bozhenko/self-healing-test-safety-gate/issues/new) with how long it took, which results made sense, and anything that broke.

## More

Options, exit codes, the output folder, how requests are matched to tests, process cleanup, what `runs/` may contain,
troubleshooting and the unsupported R2/R3/R6 checks: [DETAILS.md](DETAILS.md).
