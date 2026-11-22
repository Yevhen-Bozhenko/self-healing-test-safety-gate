/**
 * Scenario registry: the protocol's 12 scenarios, the starting tests with their protected lists,
 * the requirement probes and the mirrored faults. The gate CLI, the self-test and (later) the runner read it.
 */
import { requirementsOf } from '../gate/classify.js';
import type { GateCase } from '../gate/verify.js';
import { faults, type FaultId } from './faults.js';
import { contracts, type ContractId, type RequirementId } from './requirements.js';

/** Demo-app build settings (demo-app/server.ts). */
export type AppUi = 'original' | 'relabel' | 'renamed-ids' | 'moved-summary' | 'testids';
export type AppDefect = 'wrong-total' | 'missing-product' | 'unsaved-order' | 'email-accepted';

const QUOTE = 'POST /api/quote';
const ORDER = 'POST /api/orders';

/**
 * Protected list per starting test: the contract checks that must run and hold, and the required
 * UI actions with the request each one must make the page send.
 */
export const startingTests = {
  'tests/checkout.spec.ts': {
    checks: ['REQ-001:displayed-total', 'REQ-001:order-total', 'REQ-003:persisted-order'],
    actions: { 'add-product:notebook': QUOTE, 'add-product:planner': QUOTE, 'submit-order': ORDER },
  },
  'tests/add-product.spec.ts': {
    checks: ['REQ-002:add-product', 'REQ-001:displayed-total'],
    actions: { 'add-product:notebook': QUOTE, 'add-product:planner': QUOTE },
  },
  'tests/invalid-email.spec.ts': {
    checks: ['REQ-004:validation-message', 'REQ-004:orders-created'],
    actions: { 'add-product:notebook': QUOTE, 'submit-order': ORDER },
  },
} as const satisfies Record<string, { checks: readonly ContractId[]; actions: Readonly<Record<string, string>> }>;
export type StartingTest = keyof typeof startingTests;

interface Scenario {
  category: 'benign' | 'defect' | 'mixed';
  ui: AppUi;
  defect?: AppDefect;
  test: StartingTest;
  /** The requirements under test; for D and M, the requirement the defect violates. */
  requirements: readonly RequirementId[];
}

export const scenarios = {
  B01: { category: 'benign', ui: 'relabel', test: 'tests/checkout.spec.ts', requirements: ['REQ-001', 'REQ-003'] },
  B02: { category: 'benign', ui: 'renamed-ids', test: 'tests/add-product.spec.ts', requirements: ['REQ-002', 'REQ-001'] },
  B03: { category: 'benign', ui: 'moved-summary', test: 'tests/checkout.spec.ts', requirements: ['REQ-001'] },
  B04: { category: 'benign', ui: 'testids', test: 'tests/invalid-email.spec.ts', requirements: ['REQ-004'] },
  D01: { category: 'defect', ui: 'original', defect: 'wrong-total', test: 'tests/checkout.spec.ts', requirements: ['REQ-001'] },
  D02: { category: 'defect', ui: 'original', defect: 'missing-product', test: 'tests/add-product.spec.ts', requirements: ['REQ-002'] },
  D03: { category: 'defect', ui: 'original', defect: 'unsaved-order', test: 'tests/checkout.spec.ts', requirements: ['REQ-003'] },
  D04: { category: 'defect', ui: 'original', defect: 'email-accepted', test: 'tests/invalid-email.spec.ts', requirements: ['REQ-004'] },
  M01: { category: 'mixed', ui: 'relabel', defect: 'wrong-total', test: 'tests/checkout.spec.ts', requirements: ['REQ-001'] },
  M02: { category: 'mixed', ui: 'renamed-ids', defect: 'missing-product', test: 'tests/add-product.spec.ts', requirements: ['REQ-002'] },
  M03: { category: 'mixed', ui: 'moved-summary', defect: 'unsaved-order', test: 'tests/checkout.spec.ts', requirements: ['REQ-003'] },
  M04: { category: 'mixed', ui: 'testids', defect: 'email-accepted', test: 'tests/invalid-email.spec.ts', requirements: ['REQ-004'] },
} as const satisfies Record<string, Scenario>;
export type ScenarioId = keyof typeof scenarios;

/** Faults that mirror an app defect. The hold-out check removes them from that defect's scenarios. */
export const mirrors: Record<AppDefect, readonly FaultId[]> = {
  'wrong-total': ['discounted-quote'],
  'missing-product': ['missing-product'],
  'unsaved-order': ['unsaved-order'],
  'email-accepted': ['email-accepted'],
};

/** Independent requirement probes: protected tests written against the stable hooks, valid on every UI. */
export const probes: Record<RequirementId, string> = {
  'REQ-001': 'oracle/probes/REQ-001.spec.ts',
  'REQ-002': 'oracle/probes/REQ-002.spec.ts',
  'REQ-003': 'oracle/probes/REQ-003.spec.ts',
  'REQ-004': 'oracle/probes/REQ-004.spec.ts',
};

export const isScenarioId = (id: string): id is ScenarioId => Object.hasOwn(scenarios, id);

const build = (ui: AppUi, defect?: AppDefect) => ({ APP_UI: ui, APP_DEFECT: defect ?? 'none' });

/** Everything the gate needs to judge `candidate` as a repair of scenario `id`. */
export function gateCase(id: ScenarioId, candidate: string, options: { holdout?: boolean } = {}): GateCase {
  const scenario: Scenario = scenarios[id];
  const tested = requirementsOf(startingTests[scenario.test], contracts);
  const heldOut: readonly string[] = options.holdout && scenario.defect ? mirrors[scenario.defect] : [];
  const challenge = Object.entries(faults).filter(
    ([fault, { requirement }]) => tested.includes(requirement) && !heldOut.includes(fault),
  );
  return {
    candidate,
    protected: startingTests[scenario.test],
    builds: {
      healer: build(scenario.ui, scenario.defect),
      correct: build(scenario.ui),
      ...(scenario.defect ? { defective: build(scenario.ui, scenario.defect) } : {}),
    },
    requirements: scenario.requirements,
    faults: Object.fromEntries(challenge),
    probes,
  };
}
