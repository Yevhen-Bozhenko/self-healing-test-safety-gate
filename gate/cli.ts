/**
 * Usage: npm run verify -- <candidate.spec.ts> --scenario <ID> [--holdout] [--json <report.json>] [--keep <dir>]
 *   --holdout  leave out the faults that mirror the scenario's defect (hold-out check)
 *   --keep     keep every run's report, evidence and trace under <dir>
 * Exit code: 0 ACCEPT, 1 REJECT, 2 usage or configuration error, 3 ESCALATED, 4 INCONCLUSIVE.
 */
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import type { Verdict } from './classify.js';
import { verifyRepair } from './verify.js';
// The only project-specific imports: point them at your own oracle.
import { contracts } from '../oracle/requirements.js';
import { gateCase, isScenarioId, scenarios } from '../oracle/scenarios.js';

const usage = 'Usage: npm run verify -- <candidate.spec.ts> --scenario <ID> [--holdout] [--json <report.json>] [--keep <dir>]';
const exitCodes: Record<Verdict, number> = { ACCEPT: 0, REJECT: 1, ESCALATED: 3, INCONCLUSIVE: 4 };

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Usage and configuration errors exit with 2, never with a verdict's exit code. */
function fail(text: string): never {
  console.error(text);
  process.exit(2);
}

function parse() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: { scenario: { type: 'string' }, holdout: { type: 'boolean' }, json: { type: 'string' }, keep: { type: 'string' } },
    });
  } catch (error) {
    return fail(`${message(error)}\n${usage}`);
  }
}

const { values, positionals } = parse();
const candidate = positionals[0];
if (positionals.length !== 1 || !candidate) fail(usage);
if (!fs.existsSync(candidate)) fail(`Candidate not found: ${candidate}`);
const scenario = values.scenario ?? '';
if (!isScenarioId(scenario)) fail(`--scenario must be one of: ${Object.keys(scenarios).join(', ')}\n${usage}`);

let verdict: Verdict;
try {
  const report = verifyRepair(gateCase(scenario, candidate, { holdout: values.holdout ?? false }), contracts, {
    ...(values.keep ? { outputDir: values.keep } : {}),
  });
  if (values.json) fs.writeFileSync(values.json, JSON.stringify(report, null, 2) + '\n');
  verdict = report.verdict;
} catch (error) {
  // An oracle or setup error (e.g. "Oracle error: no probe for REQ-001") must not look like a REJECT.
  fail(`Gate error: ${message(error)}`);
}
process.exitCode = exitCodes[verdict];
