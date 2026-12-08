# Changelog

## v1.1.0-preview: Quick Mode
- Screens an existing Playwright suite with no changes to tests or config: a local proxy changes one JSON API
  endpoint's answers at a time and reruns only the tests that used it.
- Outcomes: WEAKNESS_CANDIDATE, DETECTED, INCONCLUSIVE, NOT_EXERCISED. Never returns ACCEPT. Exits 0 when the
  report is written; non-zero on setup or internal errors.
- Requires Node.js 22.13+, Playwright 1.56+, Chromium. Preview: not yet tried by independent engineers.
- CI: GitHub Actions updated to v7.

## v1.0.0: Full Gate and official experiment
- Verification gate for AI-repaired Playwright tests: protected oracle, rules R2 to R7, exit code per verdict.
- Demo app, 12 scenarios, requirement probes, adversarial self-test (37 correct decisions, 1 known false acceptance).
- Official experiment: 36 Playwright Healer attempts (tags official-freeze-b8ff4b8, official-results-8740d1c).
