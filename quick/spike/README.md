# Quick Mode spikes (internal notes)

> **Internal development notes, not user documentation.** These are the experiments used to build and check Quick
> Mode, with the raw measurements. To use Quick Mode, read [quick/README.md](../README.md).

Throwaway projects used to check Quick Mode. They are not part of the gate or the experiment. Run each command from
the spike's folder; `--out` can point anywhere.

| Spike | What it checks | Command |
| --- | --- | --- |
| `attribution/` | which test a request is attributed to, against requests that name their owner (`?owner=`) | `node ../../bin.mjs quick --baseline-only --out <dir>` then, from the repository root, `node --import tsx quick/spike/attribution/check.ts <dir>/attribution.json` |
| `plain/` | ordinary `@playwright/test` tests on the demo shop; TS config, `list` + `html` reporters, a Chromium and a Firefox project, 2 workers | `node ../../bin.mjs quick --out <dir>` |
| `https/` | an HTTPS app with a self-signed certificate (`ignoreHTTPSErrors`), ESM `.mjs` config, no projects | same |
| `cjs/` | a CommonJS `.js` config with two Chromium projects (desktop and mobile), 2 workers | same |

The owner labels in `attribution/` are read only by `check.ts`, never by Quick Mode.

## Results (2026-12-03, Windows 11, Node 24.18, Playwright 1.65.1)

**Attribution** (`attribution/`, 22 labelled requests in 9 tests, 2 workers, with `beforeAll`, a fixture that sends a
request during setup, and two late requests from pages shared through `beforeAll`):

- First attempt, with a window of `startTime` to `startTime + duration`: wrong for every test with hooks, because
  `result.duration` leaves out `beforeAll`/`afterAll` and worker fixtures (a 7 ms window, with requests up to 700 ms after
  the start). Fix: the window ends when the reporter receives `onTestEnd`.
- After the fix, 3 runs gave the same result. Both `window` and `latest-started` got 21 correct, 1 wrong, 0 unattributed
  with no margin. The wrong one is `n1`'s late request, which lands 800 ms inside `n2`: time cannot tell them apart.
- Your instruction: if windows misattribute, use latest-started and leave requests near a boundary unattributed. A 10 ms
  margin (just above the 5–7 ms gap seen between a test's end and its `onTestEnd`) gives **16 correct, 1 wrong,
  5 unattributed**. No margin removes the wrong one. Larger margins only turn correct ones into unattributed:
  25 ms gives 13/1/8, and 50 ms gives 10–11/1/10–11.

**Interruption** (Windows; real console Ctrl+C sent with `GenerateConsoleCtrlEvent`, hard kill with `Stop-Process -Force`):

- Ctrl+C: Quick Mode stops the whole tree it started (`taskkill /T /F` on Windows, the process group elsewhere).
  After that change: 5 attempts, 4 worked (exit 130, config removed, no Playwright, browser or app process left). In
  the first attempt Quick Mode never received the Ctrl+C and kept running; it was not reproduced in 4 retries, and the
  cause is unknown.
- Hard kill: the temporary config stays behind, and the next run removes it. Before the tree stop, a runner once
  survived for about 50 minutes. In 2 hard kills after the change (one between runs, one during a fault run), nothing
  was left. The listing of leftovers was checked with a planted process: the next run printed its PID and command
  and `taskkill /PID <pid> /T /F`, which stopped it.
- SIGTERM: Windows has no POSIX SIGTERM (Node's `kill('SIGTERM')` is a hard kill there), so it was not tested
  separately. Quick Mode does install handlers for SIGTERM, SIGHUP and SIGBREAK.

**Fixed after the first run on a project other than the demo** (a Vite front end with a json-server backend):

- HTTPS through the proxy hung, and the stylesheet that hung blocked the app's scripts. Two bugs: the hand-written
  certificate's PEM had an empty line, and a TLS socket wrapped around an already-read socket lost the ClientHello.
- Vite's HMR WebSocket over `CONNECT` lost its first bytes.
- The proxy kept connections to the app alive. json-server closed an idle one just as it was reused, so some tests
  failed in the baseline (they pass without Quick Mode). The proxy now opens a new connection per request and warns
  when a request fails inside it.
