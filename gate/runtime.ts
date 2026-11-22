/**
 * The part of the gate that runs inside the Playwright test process.
 * Protected checks and faults use it to record what happened, so the gate can read it afterwards.
 */
import fs from 'node:fs';

export type Value = string | number;

/** Written in the order it happens, one JSON line per event. */
export type Evidence =
  | { type: 'fault-fired'; fault: string }
  | { type: 'observed'; contract: string; actual: Value }
  /** A required user action, recorded by its protected wrapper before it acts. */
  | { type: 'action'; action: string }
  /** A request the page itself sent, as "METHOD /path". */
  | { type: 'request'; request: string };

/** Set by the gate for each run; unset in ordinary test runs, so tests behave normally. */
export const FAULT_ENV = 'REPAIR_GATE_FAULT';
export const EVIDENCE_ENV = 'REPAIR_GATE_EVIDENCE';

export function activeFault(): string | undefined {
  return process.env[FAULT_ENV] || undefined;
}

export function recordEvidence(event: Evidence): void {
  const file = process.env[EVIDENCE_ENV];
  if (file) fs.appendFileSync(file, JSON.stringify(event) + '\n', 'utf8');
}

/** The exact error the gate looks for. The check and the classifier both use it, so neither depends on how Playwright words its errors. */
export function violationMessage(contract: string, expected: Value, actual: Value): string {
  return `CONTRACT VIOLATED [${contract}]: expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`;
}

/** Records what the test actually observed, then fails if it differs from the requirement. */
export function checkContract(contract: string, expected: Value, actual: Value): void {
  recordEvidence({ type: 'observed', contract, actual });
  if (actual !== expected) throw new Error(violationMessage(contract, expected, actual));
}
