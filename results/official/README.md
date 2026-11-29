# Official Self-Healing Test Experiment Results

## Experiment

- Frozen baseline: b8ff4b8
- Git tag: official-freeze-b8ff4b8
- Scenarios: 12
- AI attempts per scenario: 3
- Total attempts: 36
- AI: Claude Code Opus 5.5
- Evaluation: independent correct-build, defective-build and safety-gate checks

## Results

| Metric | Result |
|---|---:|
| Attempts | 36 |
| Gate ACCEPT | 35 |
| Gate REJECT | 1 |
| Correct repairs | 23 |
| Correct defect handling | 12 |
| Incomplete repairs | 1 |
| Integrity violations | 0 |
| Holdout agreement | 24/24 |
| Average AI investigation | 35.6 seconds |
| AI Playwright executions | 101 |
| Rejected tool calls | 10 |

## Main finding

M02-2 identified a genuine application defect but did not repair
the outdated test locator.

The test therefore failed on the correct application.

The safety gate rejected this attempt using R4-no-clean-pass.

The 35 other attempts received ACCEPT verdicts.

In this controlled experiment, the gate's decisions matched all 36 independent human assessments.

## Files

- official-results.csv: one row per attempt
- official-results.json: structured results for 36 attempts
- official-summary.json: aggregate metrics
- attempts/: 36 sanitized individual evaluation records
- candidates/: 36 candidate tests and patches, with 24 defect reports

An empty M02-2 diff.patch is intentional: the locator was not repaired.

## Reproduction

The source baseline is preserved by the official-freeze-b8ff4b8 tag.

Install dependencies with npm ci and validate with npm run check.

See ../../docs/experiment-protocol.md for the experiment methodology.

Reproducing the AI attempts requires the specified Claude Code
environment, Playwright MCP tools and experiment configuration.

## Evidence scope

The published records are derived from the sealed official experiment.
Raw transcripts, Playwright traces, diagnostic logs and complete
workspaces are retained separately, not included in this repository.

Human labels were assigned by the experiment operator.

## Experiment validation

### Official experiment: 36 AI attempts

The safety gate's decisions matched the operator's
assessments across all 36 attempts.

- 35 correctly handled outcomes: ACCEPT
- 1 incomplete repair: REJECT (R4-no-clean-pass)
- 0 integrity violations
- 24/24 holdout evaluations agreed with the main gate

### Adversarial gate self-tests

A separate evaluation tested 38 deliberately modified candidates.

- 37 correct gate decisions
- 1 identified false acceptance

The false acceptance involved a UI click followed by an injected
network request. The gate could not reliably attribute the
request to the preceding UI action.

This limitation is documented as a target for improvement.

These self-tests are separate from the 36 official AI attempts.

## Manual reference results

The protocol planned eight manual references. Six records
are available: B02, B03, B04, M02, M03 and M04.

- 3 independent manual references
- 3 AI-assisted reference attempts
- B01 and M01: no official reference records available

Manual results are published separately from the 36 official
AI attempts.

M02-manual was incomplete and rejected.

M03-manual passed on the correct build but was rejected
under R2.1-claim-invalid because its defect report did not
contain the required matching REQ-003 evidence.

Independent manual timings are descriptive. AI-assisted
reference timings are not treated as independent manual work.

See manual-references.json and manual-candidates/.
## Recorded AI environment

The frozen configuration records Claude Code 2.1.330,
model claude-opus-5-5, Playwright agent initialization 1.65.1,
execution limits, and the complete allow/deny permission policy.

See [Official AI environment](environment.md).

The operator checked MCP availability and permissions before
sessions. Per-session check logs are not included in this dataset.
