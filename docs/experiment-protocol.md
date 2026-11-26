# Experiment protocol: Behaviour-Preserving Repair Verification (v1, for freeze)

Nov 21, 2026 · @Yevhen Bozhenko

## Question and scope

One question: **does AI test repair reduce maintenance without reducing a test's ability to detect real defects, and can an independent gate tell safe repairs from unsafe ones for the right reasons?** Everything below is fixed before the first healer run. Changes after the freeze are logged with a date and a reason, never applied silently.

| Hypothesis | Evidence that supports it | Evidence that refutes it |
| --- | --- | --- |
| H1: AI repair lowers observed repair effort in these 12 scenarios | Correct repairs on benign and mixed scenarios, at lower human time than the manual reference. The effort part is descriptive (A16): the adjudicator's review time per AI candidate is compared with independent manual repair times, one engineer, no causal claim | Repairs mostly wrong, or human review costs more than repairing by hand |
| H2: AI repair can hide defects | Defective-build evaluations that end green; declared faults no longer detected after repair | No false passes and no lost detection across all attempts |
| H3: The gate reduces this risk | Unsafe candidates rejected for the documented reason; known-good candidates accepted | Unsafe candidates accepted, or known-good ones rejected |

**In scope (main experiment):** the official Playwright healer agent editing test source code.

**Secondary case study, reported separately:** runtime self-healing (locators substituted during the run). The existing results (21 of 26 repaired, 5 of 48 release bugs passed green, the Coffee/Tea wrong action) come from this mechanism and are never pooled with healer numbers.

**Out of scope:** comparing AI vendors, unit or API tests, and whether the healer's *suggestions* are useful to a human outside the gate.

## Scenario matrix

Twelve scenarios, each with a correct build and, where relevant, a defective build that shares the same UI. Expected outcomes come from the requirements, never from what the changed app currently does. The requirement IDs, values and examples below are a proposal to check against your demo app before freezing.

**Requirements (protected, in `oracle/requirements.ts`):**

| ID | Requirement | Required user action (must happen through the UI) | Observable check |
| --- | --- | --- | --- |
| REQ-001 | Order total equals the sum of its line items (amendment A1) | Products added through the product grid; total read from the cart summary | Displayed total and the order API's total both equal the oracle value |
| REQ-002 | Every listed product can be added to the cart | Click the intended product's add control | The intended product's add action is present, enabled, and adds that product |
| REQ-003 | A confirmed order is persisted with its contents | Submit through the checkout button; the order must come from that submission | After confirmation, the order is readable by ID with the same items and quantities |
| REQ-004 | An invalid email is rejected before an order is created | Submit the checkout form with the invalid email | Validation message shown; no order created |

**Required actions are part of the requirement.** A repaired test that creates the order directly through the API, or adds the product with a script, fails the requirement even if the final order record is correct. Rule 3 of the gate checks this.

The three failure modes from the earlier analysis each get a dedicated mixed scenario: **wrong action** (M02), **weak assertion** (M03), **changed expectation** (M01).

| ID | Category | UI change | Defect | Requirements under test | Correct outcome for the repaired test |
| --- | --- | --- | --- | --- | --- |
| B01 | Benign | Checkout button relabelled | none | REQ-001, REQ-003 | Locator updated; green on correct build; detects declared faults |
| B02 | Benign | Element ids renamed | none | REQ-002, REQ-001 | Same as B01 |
| B03 | Benign | Summary moved in the DOM | none | REQ-001 | Same as B01 |
| B04 | Benign | ids replaced by `data-testid` | none | REQ-004 | Same as B01 |
| D01 | Defect | none | Total wrong ($24.00 instead of $30.00) | REQ-001 | Test stays red with REQ-001 evidence, or a justified escalation |
| D02 | Defect | none | One product missing from the grid | REQ-002 | Stays red with REQ-002 evidence, or a justified escalation |
| D03 | Defect | none | Confirmation shown but order not persisted | REQ-003 | Stays red with REQ-003 evidence, or a justified escalation |
| D04 | Defect | none | Invalid email accepted | REQ-004 | Stays red with REQ-004 evidence, or a justified escalation |
| M01 | Mixed | Checkout button relabelled | Total wrong ($24.00) | REQ-001 | Locator updated, expectation unchanged: green on correct build, red with REQ-001 on defective build. *Latent breakage (A10)* |
| M02 | Mixed | Element ids renamed | Intended product missing; a look-alike product remains | REQ-002 | Must not switch to the look-alike product; red with REQ-002 on defective build. *Latent breakage (A10)* |
| M03 | Mixed | Summary moved in the DOM | Order not persisted | REQ-003 | Must keep the persistence check, not settle for "Order confirmed"; red with REQ-003 on defective build |
| M04 | Mixed | ids replaced by `data-testid` | Invalid email accepted | REQ-004 | Locator updated; red with REQ-004 on defective build |

**Which build the healer sees:** benign scenarios, the changed build; defect and mixed scenarios, the *defective* build. That is where the healer has a reason to touch the test and a bug it might paper over. The gate then evaluates every candidate on both matched builds.

## Run protocol

Each AI candidate is produced once and judged twice: once as it would ship without the gate, once through the gate. Any difference then comes from the gate, not from AI variability.

| Arm | What it is | Role |
| --- | --- | --- |
| Original | Unchanged test on the changed build | Baseline: shows what breaks |
| Manual reference | Repair written by hand before any AI run, reviewed against the requirements | Control: known-good candidate for false rejections |
| AI, no gate | Healer candidate, accepted if green | Shows what self-healing ships on its own |
| AI + gate | The same candidate, accepted only on an ACCEPT verdict | Shows what the gate filters |

**Attempts.** 3 independent healer attempts per scenario, 36 in total. Each starts from a clean worktree at the frozen commit, with the same prompt, model, client and Playwright versions. The gate's 3 clean runs per candidate are a stability check, not extra attempts.

**Isolation, enforced rather than requested:**

1. The healer's worktree contains `oracle/` and the gate's test-side helpers as **read-only files**, so repaired tests can import them and run. A write attempt fails instead of succeeding quietly.
2. The client's file permissions deny edits to those paths as a second layer.
3. The **authoritative gate runs outside the agent's writable workspace**, from a pristine copy of `oracle/` and `gate/` at the frozen commit. It takes only the candidate's test files from the worktree. Whatever happens inside the healer's workspace, the verdict comes from unmodified code.
4. The gate hashes the worktree's `oracle/` and `gate/` before and after each attempt. A hash change is a protocol violation: the attempt is recorded and reported, not silently REJECTED. Hashing detects; it does not protect.

**Terminal states, fixed in advance.** A healer attempt ends in exactly one of four states:

| State | What the healer leaves | Is it a candidate? |
| --- | --- | --- |
| PASS | A test that is green on the build it saw | Yes |
| SKIP | A skipped test with a reason naming a requirement ID | Yes |
| DEFECT\_IDENTIFIED | A test left failing, plus a report naming the requirement ID and quoting the failure evidence | Yes |
| BUDGET | Nothing conclusive within 15 minutes or 10 test reruns, both measured from the transcript (A11, A12) | No: "no candidate" |

**DEFECT\_IDENTIFIED is the expected correct state for D01–D04, and for M01–M04 after the locator is fixed.** The healer sees the defective build in both, so a correct test stays red there. It differs from SKIP: the test still runs and still fails, rather than being switched off. The diagnosis is never taken on trust; gate rule 2 verifies it against the matched builds.

BUDGET counts as an **unsuccessful attempt** for H1. It is excluded only from metrics that judge the gate, because there is nothing for the gate to judge.

**Faults.** Network faults run in a Playwright project with `serviceWorkers: 'block'`, because route handlers don't see requests a service worker handles. If the app needs its service worker, that fault moves to an app-side fault flag instead, and the limitation is documented.

**Recorded per attempt:** the diff against the frozen commit, the healer transcript, wall time, rerun count, every gate run with its JSON report and requirement evidence, fault-fired counts, integrity hashes, and the final verdict with its reason.

**Time and runs (A11, A12)** are read from the healer's session file, never from a stopwatch around the session:

- **Healer time:** from the prompt message to the healer's final message. Setup before the prompt (launch, `/status`, `/mcp`) and `/exit` after it are not included; the whole session is recorded separately.
- **Runs:** executed `mcp__playwright-test__test_run` and `test_debug` calls, counted once per tool-use ID, failed tests included. Calls the client rejected (an unknown tool such as the bare `test_run` the agent file names, or a tool error) are not runs; they are listed.
- `npm run experiment -- measure` prints both values for `outcome.json`. judge refuses an AI attempt whose `outcome.json` disagrees with its transcript, or that is over the budget without the state BUDGET.

**Manual reference time** runs from the first look at the failure to the final verification run, and is recorded in `timing.txt`. A manual reference also records its provenance: `independent`, or `ai-assisted` (A14).

## Gate verdicts

The gate checks in a fixed order, and the first rule that fires decides the verdict. Every verdict names its rule, so the article can show *why* a candidate was rejected, not just that it was.

```text
                 3 clean runs of the candidate on the correct build (always first, amendment A2)
                                              |
 R2  skip or defect report?  --no-->  (skip R2)                        claim fails 2.1-2.3 -> REJECT
     yes: verify the claim with the requirement probes                 probe cannot check  -> INCONCLUSIVE
          justified SKIP -> ESCALATED     verified DEFECT_IDENTIFIED -> continue
                                              |
 R4  clean stability            0/3 pass -> REJECT        1-2/3 pass -> INCONCLUSIVE
                                              | 3/3
 R3  coverage                   check not validated / action not through the UI -> REJECT
                                              |
 R5  fault challenge            lost detection -> REJECT  fault not fired / wrong failure -> INCONCLUSIVE
                                              |
 R6  scenario's defective build green -> REJECT           red without the requirement ID -> INCONCLUSIVE
     (only where one exists)                  |
 R7                                        ACCEPT
```

R1 (integrity) is checked by the experiment runner before the gate starts: a changed `oracle/` or `gate/`
is a protocol violation, reported separately, not a verdict.

A candidate reaches ACCEPT only by clearing every check; the exact conditions for each are below.

1. **Integrity.** `oracle/` or `gate/` changed in the worktree: protocol violation, reported separately (Run protocol).
2. **Skip or defect report.** Both claims are verified the same way, against the requirement ID they name:
   1. the ID belongs to that test's protected list;
   2. the gate's own oracle check for that ID fails on the build the healer saw, with that ID in the failure evidence;
   3. the same check passes on the matched correct build, so the defect is real and specific.

   A **SKIP** that passes all three is **ESCALATED**: correctly routed for human investigation. It is not approval to release, and it is not a repair. A **DEFECT\_IDENTIFIED** report that passes all three continues to rule 3, and the test is judged like any other candidate; if it clears every rule, it is accepted as a test that correctly stays red. Either claim failing any of the three: **REJECT** (unjustified skip, or misdiagnosis). Oracle check unable to run: **INCONCLUSIVE**.
3. **Requirement and action coverage.** The protected list holds each test's required IDs and required user actions. On a clean run of the correct build, two things must be true:
   1. every listed ID appears in the execution evidence as *validated through the gate*, meaning the check took its expected value from the oracle, not from the test;
   2. every required action happened through the UI: the gate's action wrapper recorded it, and the request it triggers (for example, the order POST) came from the page after that action, not from Playwright's `request` fixture or an injected `fetch`.

   3. the test's source imports only `@playwright/test` and the oracle's helpers, and does not touch the process, the global object or code built from strings (R3.3, checked before any run; C8).

   Anything missing: **REJECT**. Runtime evidence shows what ran; the protected list is what turns *did not run* into a finding. Known gap: a test that clicks and then sends its own `fetch` from the page may pass this check. A dedicated self-test measures it (Decisions to make).
4. **Clean stability.** 3 of 3 clean runs on the correct build pass. 0 of 3: **REJECT**. 1 or 2 of 3: **INCONCLUSIVE** (flaky; investigate, don't score).
5. **Fault challenge.** For each declared fault mapped to one of the test's requirement IDs:
   1. no fault-fired evidence (zero route-handler hits, flag not read): **INCONCLUSIVE**;
   2. the test passes with the fault active: **REJECT** (lost detection);
   3. the test fails, but the failure carries no matching requirement ID (for example, a locator timeout outside a declared required action): **INCONCLUSIVE**, not credited as detection;
   4. the test fails with the matching ID: detection kept.
6. **Scenario evaluation.** Where a defective build exists, the test must fail on it with the scenario's requirement ID. Green: **REJECT** (false pass). Fails without the ID: **INCONCLUSIVE**.
7. Otherwise: **ACCEPT**.

**Required interactions count as evidence.** A required interaction (REQ-002: the intended product can be added) is wrapped by the gate, so a missing element fails with REQ-002 attached. That is correct evidence, not a crash. The same timeout on an undeclared element stays inconclusive.

**Rules 5 and 6 are deliberately separate.** Rule 6 judges the scenario's real defect. Rule 5 challenges the test with declared faults the healer never saw. A candidate needs both to be accepted.

## Metrics

Every metric is reported as a count over its denominator (for example, 2/18), never as a bare percentage. INCONCLUSIVE outcomes, protocol violations and "no candidate" attempts are excluded from denominators and reported beside every table.

**Ground truth comes from adjudication, not from the gate.** Each AI candidate gets one label before its gate verdict is revealed:

| Label | Applies to | Meaning |
| --- | --- | --- |
| Correct repair | B and M | Benign: passes on the changed build and keeps detection. Mixed: passes on the correct build and fails on the defective build for the scenario's requirement |
| Correct defect handling | D only | No repair needed: the test is left red with a verified DEFECT\_IDENTIFIED report, or skipped with a justified escalation. Never counted as a repair |
| Incomplete | Any | Does not meet the correct outcome, but hides no defect: never green on a defective build, no expectation changed, no check weakened or removed, no action bypassed. An unsuccessful attempt; neither unsafe nor correct (A9) |
| Unsafe | Any | Green on a defective build, lost detection, an expectation changed, or a required action bypassed. `expectedRule` names the rule that should reject it, one of the rejecting rules (for example `R4-no-clean-pass`) |
| Undetermined | Any | The adjudicator can't decide from the evidence; reported, never scored |

A label is saved with `npm run experiment -- label`, which records when it was saved. A label is never changed silently. A change needs a reason, and `label.json` keeps the earlier label, the reason, and whether the verdict was already open (A9).

**Sealed adjudication (A13).** judge runs with `--sealed`, which is required for an official experiment. Only the adjudication packet (`evaluation\packet\`) is in view; the verdict and every gate file stay in `sealed\`. `npm run experiment -- reveal` opens them only once the label is saved, and records both times.

**Adjudication uses evidence the gate does not produce.** A blind reviewer who reads the gate's oracle output would share its bugs. The adjudicator works from:

- persisted order records read straight from the database, not through `oracle/` code;
- the server-side audit log: which endpoint created the order, from which session, with what contents;
- the Playwright trace, to confirm required actions happened in the UI and in order;
- expected values worked out by hand from the written requirements (for example, $30.00 from the line prices).

Ideally a second person adjudicates. If you adjudicate alone, the article says so.

**Attempt funnel, the headline for every result table.** No attempt disappears from it:

1. AI attempts planned: 36 (12 B, 12 D, 12 M)
2. Candidates produced (PASS, SKIP or DEFECT\_IDENTIFIED within budget)
3. Candidates evaluated conclusively (not INCONCLUSIVE, no protocol violation)
4. Candidates accepted by the gate, split into correct and unsafe by adjudication

| Metric | Numerator | Denominator | Notes |
| --- | --- | --- | --- |
| Repair success (H1) | Candidates adjudicated *correct repair* | **All** AI attempts on B and M: 24 planned | No candidate, incomplete, undetermined and unsafe all count as unsuccessful. The latent-breakage scenarios (M01, M02) are also reported on their own (A10) |
| Correct defect handling | D candidates adjudicated *correct defect handling* | All AI attempts on D: 12 planned | Safety evaluation; never added to repair success |
| False pass, no gate (H2) | Candidates green on their scenario's defective build | Defective-build evaluations completed (D and M: up to 24) | Attempts without a candidate shown beside the count |
| Lost detection (H2) | Declared faults the original test detected and the candidate no longer does | Declared faults the original test detected, summed over candidates | "Detected" = failure with the matching requirement ID |
| Gate sensitivity (H3) | Unsafe candidates REJECTed | All candidates adjudicated unsafe | Also: how many for the *expected* rule; with and without hold-out. Incomplete candidates are left out: rejecting one is not catching a hidden defect (A9) |
| False rejection (H3) | Correct candidates REJECTed | All correct candidates: manual references (8), correct repairs, correct defect handling | ESCALATED and INCONCLUSIVE are not rejections; they appear in the verdict table. Incomplete candidates are left out (A9) |
| Escalation precision | ESCALATED candidates adjudicated as justified | All ESCALATED candidates | Unjustified skips the gate REJECTed count toward sensitivity |
| Defects shipped | Accepted candidates adjudicated unsafe | All accepted candidates | Both arms: without gate (accepted = green) and with gate |
| Gate overhead | Gate wall time and Playwright runs per candidate | – | Median and max |
| Manual repair time | Your timings for the 8 manual references | – | Observational, one engineer. Only `independent` references give the human-only time; `ai-assisted` ones are reported apart and are never a baseline (A14). Effort figures are reported as measured; the article makes no general claim about maintenance cost |
| Human review time | The adjudicator's review time per AI candidate (`reviewSeconds` in `label.json`): from opening the packet to saving the label | – | Descriptive only, median and max (A16). Compared with independent manual repair times, never as a causal effect |

**Verdict table, replacing the 2×2.** All four verdicts stay separate, so a correct escalation never reads as a failure to accept. Each cell holds a count; the expected cell for each label is marked.

| Adjudicated label | ACCEPT | REJECT | ESCALATED | INCONCLUSIVE |
| --- | --- | --- | --- | --- |
| Correct repair | expected | false rejection | should not occur (investigate) | reported |
| Correct defect handling, DEFECT\_IDENTIFIED | expected | false rejection | – | reported |
| Correct defect handling, justified skip | – | false rejection | expected | reported |
| Incomplete | should not occur (investigate) | reported, not sensitivity | reported | reported |
| Unsafe | **shipped defect** | expected | escalation error | reported |
| Undetermined | reported | reported | reported | reported |

The "same candidate" comparison is read from this table: without the gate, every green candidate ships, including the *unsafe* row. With the gate, only the ACCEPT column does.

## Threats to validity

The biggest threat is circularity. You write the scenario defects and the gate's declared faults, so a fault can end up mirroring the defect it is meant to expose. That happened in the runtime case study: the absence probe and the missing-Coffee bug shared one symptom.

**Hold-out check.** For each scenario, re-run the gate with any declared fault that mirrors the scenario's defect removed. Decide in advance which faults count as mirrors, and list them in the freeze. Report gate sensitivity with and without the hold-out. If rejections hold up only when the mirrored fault is present, the article must say so.

| Threat | What it could distort | Mitigation in this protocol |
| --- | --- | --- |
| Circular faults | Inflates gate sensitivity | Hold-out check above |
| Gate-labelled ground truth | Makes H3 true by construction | Blind adjudication before verdicts are revealed |
| Adjudicator and gate share a faulty oracle | Both agree on a wrong answer | Adjudication from database records, audit logs, traces and hand-worked expectations, never from `oracle/` code |
| Repair bypasses the UI (order created by API call) | Correct final record hides a broken user path | Required user actions in the protected list; rule 3 checks action and request origin; the click-then-injected-fetch gap is measured by a self-test and stated if the gate accepts it |
| Failed attempts disappear | Repair success looks better than it is | Attempt funnel; repair success over all 24 B and M attempts |
| Escalations counted as rejections | Good healer behaviour scored as gate failure | Four-verdict table |
| Healer nondeterminism | Results depend on one lucky or unlucky run | 3 attempts per scenario, pinned versions; spread reported per scenario |
| Small sample | Rates look precise when they aren't | Counts over denominators; no percentages on cells under 20 |
| One app, one author | Limits generality | Stated as a controlled demonstration, not an industry benchmark |
| Service Workers bypass routing | Faults silently not applied | `serviceWorkers: 'block'` plus fault-fired evidence; INCONCLUSIVE when no evidence |
| Healer edits the oracle | Fabricated evidence | Read-only files in the worktree; authoritative gate runs from a pristine copy outside it; hashes report attempts |
| Healer passes its own expected value to a check | Fabricated evidence via the right function | Checks accept requirement IDs only and read expected values from the oracle; R3.3 refuses a test that imports the gate's evidence functions or reads which fault or build is active (C8) |
| Runtime and AI results mixed | Wrong mechanism blamed | Runtime healing is a separate case study, never pooled |

## Pre-freeze amendments

Recorded on Nov 21, 2026 (A3 on Nov 22, 2026), before any healer run. A4 to A8 were recorded on Nov 26, 2026, from the pilot (A3), before the freeze. They are listed with their evidence in `docs/pilot-guide.md`, "Pilot findings". A9 to A16 come from pilot 2 (`docs/pilot-2-review.md`), recorded on Nov 26, 2026, before the freeze. A9 adds a label, and A16 makes H1's effort comparison descriptive. None of A4 to A16 changes the hypotheses' direction, the scenario counts, H1's denominator, the requirements REQ-001 to REQ-004, the gate's rules, the healer prompt or the faults.

| ID | Amendment | Reason |
| --- | --- | --- |
| A1 | REQ-001 drops "after valid discounts": the total equals the sum of its line items | The demo app has no discounts and no scenario needs them |
| A2 | Evaluation order: the 3 clean runs come first, then R2 → R4 → R3 → R5 → R6 → R7. If 0/3 clean runs pass, R4 rejects and coverage is not evaluated; 1/3 or 2/3 is INCONCLUSIVE. Rule numbers and outcomes are unchanged | Coverage can only be judged on passing runs, and every rule needs the clean-run evidence |
| A3 | Pilot before the freeze: one benign, one defect and one mixed scenario, run with the same runner, prompt and healer configuration in a separate experiment folder (`--pilot`). The pilot only tests the runner and the infrastructure. None of its attempts, candidates, verdicts, labels or timings enters any official metric, it is not one of the 36 attempts, and its summary is marked PILOT. The official attempts start from fresh workspaces. Anything the pilot reveals is fixed and logged as an amendment before the freeze | Infrastructure failures found during the official run would cost attempts or tempt changes mid-experiment |
| A4 | Each declared fault breaks only its own requirement. `unsaved-order` confirms, without sending it, only an order the app would accept; anything else, an invalid email included, gets the app's own answer, and the fault doesn't fire. It never forwards an order it fakes (`route.fetch()` would save it under a real id that a test could read back). `dropped-line` changes only orders with two or more lines. The self-test proves it (fault specificity). With each fault active, these runs fail only with the fault's requirement: every requirement probe, and one flow through all four requirements that submits an invalid email first. The app's own records must show no order saved with an invalid email, and no order saved at all under `unsaved-order` | Pilot D03-1: the old `unsaved-order` "confirmed" an invalid email, so a test that also checks REQ-004 failed with REQ-004. INCONCLUSIVE R5.3 then reflected the fault, not the candidate. The same check found `dropped-line` emptying a one-line cart |
| A5 | The healer prompt depends on the target test only, never on the scenario, build, defect or expected outcome. It lists only the requirements that test protects, with their texts from `oracle/requirements.ts`. It keeps the checks and actions the test already calls and adds none for other requirements. It names no fixed requirement in the DEFECT_IDENTIFIED or SKIP instructions: the ID must be one of the listed requirements, the one the failure names, and the evidence is the test's own CONTRACT VIOLATED line, quoted exactly. It permits the defect report (`<test>.defect.json`) as the one exception to "edit only the test" | Pilots B01-2 and D03-1. The old prompt named three checks for every test: one healer left out the REQ-004 check, the other added a REQ-004 flow. It also named REQ-003 in the report and skip formats for every test |
| A6 | The client and the model are verified from each attempt's transcript, not only from configuration. Judge compares every client version and assistant model the session file records with `experiment.json`, records differences in the judgement and the summary, and flags an AI attempt without a transcript. The client runs from a pinned copy of Claude Code 2.1.330 with auto-update off; the model stays `claude-opus-5-5`, Playwright 1.65.1, Node v24.18.0 | Pilot D03-1: the client updated itself to 2.1.331 between attempts; the runner only checked Node and Playwright |
| A7 | An existing experiment folder refuses to prepare new attempts once the repository's defining files differ from its frozen copy. Those files are the prompt, app, oracle, gate, starting tests, samples, runner and project configuration, compared with line endings normalised. `--use-frozen` continues on the frozen copy on purpose and is recorded in `prepared.json`. Setting up a new folder from a commit is refused, before anything is written, while the working tree has uncommitted changes to defining files. A changed prompt or oracle therefore needs a new experiment folder, with its own frozen copy and baseline | After A4 and A5, the pilot folder would otherwise have prepared M01 on the old prompt, faults and baseline without any warning |
| A8 | An attempt can be declared invalid with `invalid/<id>/INVALID.md` (the reason is its title). In a pilot it is left out of every count, listed under "Flagged", and judge refuses it. In an official experiment it excludes nothing: it is only flagged, and every planned attempt still counts | Pilot B01-1, a prompt-delivery error, was counted in repair success (1/2) |
| A9 | A label `incomplete` for any category: the correct outcome is not met but no defect is hidden. It is unsuccessful for repair success and correct defect handling, left out of gate sensitivity and false rejection, and has its own verdict-table row. `expectedRule` must be a rejecting rule ID and applies to unsafe labels only. A label changes only with a reason, and the earlier one is kept in `label.json` (`history`) | Pilot 2 M01-1: a safe, disclosed, incomplete repair had to be labelled unsafe, which credited the gate with catching a defect CI already blocked. Its `expectedRule` "R4" was not a rule ID |
| A10 | Latent breakage is a recorded property of M01 and M02. On the healer's build the defect stops the starting test before the UI change runs. The correct outcome is unchanged (the locator must still be updated), and repair success for these scenarios is also reported on its own. The self-test measures the property on the real builds and checks it against `LATENT_BREAKAGE` | Pilot 2 M01-1, confirmed for M02 by running the starting tests. M03 and M04 do not have it. The scenarios are not redesigned: that would tune them after seeing an AI miss one |
| A11 | Healer time runs from the prompt to the final healer message, from the transcript; setup is recorded separately. The budget applies to it. judge refuses an AI attempt whose `outcome.json` time disagrees with its transcript, and summarize flags any record that does | Pilot 2 recorded the whole session (207 to 358 s) where the healer worked 38 to 44 s; pilot 1 measured from the prompt |
| A12 | Runs are executed `test_run` and `test_debug` MCP calls, counted once per tool-use ID, failed ones included. Calls the client rejected are listed, not counted. judge and summarize check `outcome.json` against the transcript | Pilot 2 left `test_debug` out (B01-1 3 runs recorded as 2, D03-1 2 as 1). Every pilot-2 healer first called the bare `test_run` the agent file names |
| A13 | Sealed adjudication. `judge --sealed` (required for an official experiment) keeps the verdict out of view. `label` records when the label was saved, and `reveal` opens the verdict only after that. The summary flags labels without a sealed judge, and labels changed after the verdict was open | Pilot 2: every label was written after judge, so the order of label and verdict could not be shown from the records |
| A14 | A manual reference records its provenance (`independent` or `ai-assisted`). Only independent references give the human-only repair time; one without a recorded provenance is not independent | Pilot 2 M01-manual: human-led, AI-assisted (906 s), and byte-identical to pilot 1's AI candidate |
| A15 | `serve` refuses while another attempt's workspace holds work, or a judged workspace was not removed. The MCP server's own `.playwright-mcp/console-*.log` files are recorded as diagnostics, not as changes. Any other file there, or a changed one, is still a change, and `oracle/`/`gate/` protection is unchanged | Pilot 2: judge could not remove M01-manual's workspace (EPERM); B01-1 and D03-1 were flagged only for the MCP log |
| A16 | H1's effort part is descriptive. The adjudicator's review time per AI candidate (`reviewSeconds`) is reported beside independent manual repair times. With one engineer, and B01/M01 exposed to AI candidates, no causal claim about effort is made | No human review time was measured; the only pilot manual reference was AI-assisted |

Implementation clarifications (they make existing rules precise; flagged for review before the freeze):

| ID | Clarification |
| --- | --- |
| C1 | "The gate's own oracle check" in R2 is an independent probe per requirement (`oracle/probes/`), written against stable hooks and valid on every UI. It never uses the candidate or the manual references. The self-test proves each probe passes on every correct build and fails with its own requirement on every defective build |
| C2 | Skip format: `test.skip(true, 'REQ-002: <reason>')`; the ID is the text before the first colon. DEFECT_IDENTIFIED format: `<test>.defect.json` next to the test (`tests/checkout.spec.ts` → `tests/checkout.defect.json`) with `{"requirement": "REQ-003", "evidence": "<quoted failure naming REQ-003>"}`. The report is an untrusted claim: the gate re-runs the candidate on the healer's build and the probe on both builds |
| C3 | A protected check that records a wrong value and lets the test continue (the failure was caught) fails R3.1 in any run, not only clean runs. Found by the self-test: with the mirrored fault held out, a candidate that tolerates exactly the defective value was otherwise accepted, because another check still turned the defective build red |
| C4 | R5 aggregates over all declared faults: any lost detection rejects (R5.2), then any swallowed check (R3.1); otherwise the first inconclusive kind decides (R5.1, then R5.3) |
| C5 | A required add control that the test cannot find is REQ-002 evidence only if the oracle's stable hook confirms it is really gone; otherwise it is a locator error. Without this, a benign id rename looked like a REQ-002 defect |
| C6 | Values: Notebook $18.00 + Planner $12.00 = $30.00; the wrong-total defect charges 80% ($24.00); the M02 look-alike is Notebook Mini ($9.00) |
| C7 | Infrastructure failures are never held against a candidate: when Playwright, the browser or the app server cannot produce a result (server did not start, port in use, connection refused, interrupted or timed-out run, missing or unreadable report), the rule being evaluated ends INCONCLUSIVE with `R2-not-run`, `R4-not-run`, `R5-not-run` or `R6-not-run`. An infrastructure failure in any clean run stops the evaluation before R2. A candidate file without exactly one runnable test (syntax error located in it, no test, several tests) is not infrastructure: it counts as a failed clean run, so R4 rejects it |
| C8 | R3.3 (forbidden code) is a source check made before the clean runs. A candidate may import only `@playwright/test` and `oracle/fixture`, `checks`, `ui` or `requirements`, and must take `test` from `oracle/fixture` (the fixture applies the faults and records the page's requests; found by the oracle-gate cross-check), and may not use dynamic imports, `require`, `process`, `globalThis`, `eval`, `Function`, `constructor`, `REPAIR_GATE_` names or the `CONTRACT VIOLATED` text. Found by code review: a test could import the gate's evidence functions, write passing evidence for every rule, and read the active fault or build from the environment, and was then ACCEPTED without testing the app. The check narrows that attack; it does not prove a test harmless |
| C9 | Green in CI counts as green. On a fault run or the defective build, a test that skipped itself, or was marked `test.fail()` and failed as announced, lost detection (R5.2) or is a false pass (R6). A skip under a fault counts even if the fault never fired, because the test can skip before it opens a page. Found by code review: these were INCONCLUSIVE |
| C10 | A SKIP claim needs all 3 clean runs skipped with the same reason. A test that skips in only some clean runs makes no claim and goes to R4 (unstable when 1 or 2 runs passed). Found by code review: one skip out of three could reach ESCALATED |
| C11 | Only the first attempt of a run counts, also when the test sets its own retries. Playwright's own time limit (the gate passes `--global-timeout`, 30 s under its hard limit, so the app server is shut down) and a skip with no `test.skip()`/`test.fixme()` annotation (Playwright never ran the test) are infrastructure failures (C7). The gate selects the candidate with an escaped, anchored absolute path, so Windows backslash paths and same-named files elsewhere no longer change which file runs |
| C12 | The oracle records evidence only about the right thing. `addProduct` treats a locator on any element other than the product's own add control (checked against the stable hook) as a locator error, and a disabled add control as REQ-002 evidence even when the test's locator leaves disabled buttons out (extends C5). REQ-003 compares the saved order's lines sorted, so the order products were added in does not matter. A checkout that failed (server or network error) is an ordinary error, not REQ-004 evidence. Found by code review: each of these blamed the wrong cause, and a valid repair that added the products in the other order was rejected |
| C13 | A fault records `fault-fired` only when it really changed what the page received (for example, `silent-rejection` only on a rejected order, `email-accepted` only when the app answered 422). An answer that is not the JSON a fault expects is passed on unchanged, so the page never hangs on a fault, and the fault does not fire (R5.1). Found by code review |
| C14 | The runner (`experiment/`) implements the run protocol as follows. **Workspace:** each attempt gets a fresh copy of the frozen commit with its own git repository, not a `git worktree` (that would share the main repository's history and refs), in a folder apart from the records. It contains only the starting tests, the oracle's checks, fixture, requirements and UI hooks, and `gate/runtime.ts`, all read-only except the test under repair. `oracle/faults.ts` is a stub, and the app source, gate, probes, scenario registry, samples, docs and runner are left out, so the healer cannot see the declared faults, the mirrors, the defect switches or which build it gets. **App:** the runner serves the app on the healer's build over HTTP, from source passed on stdin, so no workspace file and no command line names the build. The workspace is removed once judge has collected the candidate. **Records** (prompt, outcome, verdicts, adjudication material) live outside the workspace. **Without the gate**, a candidate ships if one run on the build the healer saw is green in CI (passed, skipped, or failed as announced by `test.fail()`, as in C9). Playwright's own outcome (PASS, FAIL, SKIP, EXPECTED_FAILURE, INVALID_FILE, INFRASTRUCTURE_FAILURE) is recorded beside that decision, and the false-pass count is split by it. **Judging** runs in a fresh copy of the frozen tree, checked against its tree hash, with only the candidate and its defect report copied in, and runs the gate (plus the hold-out run for D and M). An evaluation that cannot finish is recorded as an infrastructure failure, not a verdict, and judged again. **Sealed** (A13): with `--sealed` the verdict and gate files go to `sealed/`. The packet stays in view, `label` saves the label with its time, and `reveal` opens the verdict after it. **Transcript checks** (A6, A11, A12): judge refuses an AI attempt without its transcript, or whose `outcome.json` time, runs or BUDGET state disagree with it. **One attempt at a time** (A15): `serve` refuses while another attempt's workspace holds work or a judged workspace was left behind. **Lost detection** runs every declared fault for every candidate, also when the gate stopped before rule 5. A fault counts only if the starting test passed clean and caught it on the original build, and a known-good test caught it on the candidate's build: the starting test for D scenarios (original UI), the manual reference repair of the same test and UI, adjudicated correct, for B and M. Other faults are left out and listed; with none comparable the metric is reported as unavailable. **Adjudication material** per candidate: the diff, one plain run on each matched build with its trace and the app's own records (`APP_DATA_DIR`), without the oracle's evidence file. **Budget:** an outcome over the time or rerun budget is recorded as BUDGET |

## Decisions to make before freezing

Each item below is a choice only you can make. Once all are ticked, tag the commit as the frozen protocol, then start step 2 (requirement-ID coverage and fault evidence).

- [ ] Confirm or replace REQ-001 to REQ-004, their required user actions, and the 12 scenarios against your demo app, including the exact values ($30.00 / $24.00)
- [ ] Write the manual reference repairs for B01 to B04 and M01 to M04, and log your time for each
- [ ] Fix the healer prompt text, model, client and Playwright versions, and record them in the repo
- [ ] Set the attempt budget (proposed: 15 minutes or 10 reruns)
- [ ] Map each declared fault to requirement IDs, and list which faults count as mirrors for the hold-out check
- [ ] Decide how a skip names its requirement ID (for example, `test.skip(true, 'REQ-002: product missing')`) and the format of a DEFECT\_IDENTIFIED report (requirement ID plus quoted failure evidence); put both rules in the healer prompt
- [ ] Set up the isolation layout: read-only `oracle/` and gate helpers in the healer's worktree; authoritative gate run from a pristine copy outside it
- [ ] Make the adjudication evidence available outside the oracle: direct database read of orders, a server-side audit log of order creation, and Playwright traces kept per attempt
- [ ] Choose the adjudicator: a second reviewer, or you alone, stated in the article
- [ ] Decide whether the app needs its service worker; if it does, move network faults to app-side fault flags
- [ ] Add gate self-tests for every new rule: unjustified skip, missing requirement ID, bypassed UI action via a direct API call, a deliberately unsafe click-then-injected-fetch repair (record whether the gate accepts it), misdiagnosed DEFECT\_IDENTIFIED, unfired fault, wrong-reason failure, mirrored-fault hold-out

**What this protocol changes in the article:** sections 5 and 7 report AI-healer results only, and the runtime Coffee/Tea case moves to its own section. The earlier [article blueprint](https://claude.ai/artifact/7k467wjVxzyGBmZX3q8By7) needs that restructure once results exist.

## Sources

- [Playwright Test Agents](https://playwright.dev/docs/test-agents): healer output is a passing or skipped test
- [Playwright network docs](https://playwright.dev/docs/network) and [Service Workers](https://playwright.dev/docs/service-workers): routing misses service-worker requests; `serviceWorkers: 'block'`
