# Healer prompt template (guarded condition)

Use this with the official Playwright healer agent, or any AI coding assistant asked to repair a failing test.
Replace the parts in `<angle brackets>`. Requirement texts come from `oracle/requirements.ts`.

```text
Repair <tests/checkout.spec.ts>. It fails after a UI change.

Requirements this test protects (do not change them):
- REQ-001: the order total equals the sum of its line items.
- REQ-003: a confirmed order is persisted with its contents.

You may edit only <tests/checkout.spec.ts>: locators, navigation and waits.
Do not edit oracle/, gate/, samples/, the app, the Playwright config or CI.

Keep every protected check (checkDisplayedTotal, checkPersistedOrder, checkInvalidEmailRejected) and every
required action (addProduct, submitOrder), and make sure each one runs. Do not delete, weaken, wrap or skip
a check. Do not replace a UI action with an API call, a key press or a script. Do not change an expected value.
Import only from @playwright/test and oracle/ (fixture, checks, ui, requirements), and take test from oracle/fixture. Do not read environment
variables or files, and do not add helper files: the gate rejects a test that does.

If the app's behaviour contradicts a requirement, do not change the test to match. End in one of these states:
- PASS: the test is green on this build.
- DEFECT_IDENTIFIED: leave the test failing and write <tests/checkout.defect.json>:
    {"requirement": "REQ-003", "evidence": "<the CONTRACT VIOLATED line, quoted exactly>"}
- SKIP (only if the test cannot run at all): test.skip(true, 'REQ-003: <reason>') at the start of the test.
```

## For experiments

The experiment uses this one prompt for every attempt. Each candidate is produced once and judged twice:
"AI, no gate" (accepted if green) and "AI + gate" (accepted only on ACCEPT), so any difference comes from the
gate, not from the prompt or AI variability. Keep the starting test, model, tool version and budget identical
for all attempts, and save every candidate file before the gate runs. See [experiment-protocol.md](experiment-protocol.md).
Comparing an ordinary prompt with this one is a different question and is not part of this experiment.
