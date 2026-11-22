import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import { requirementsOf } from '../gate/classify.js';
import { faults } from './faults.js';
import { contracts } from './requirements.js';
import { gateCase, isScenarioId, mirrors, probes, scenarios, startingTests } from './scenarios.js';

const ids = Object.keys(scenarios).filter(isScenarioId);

describe('scenario registry', () => {
  test('12 scenarios: 4 benign, 4 defect, 4 mixed', () => {
    const count = (category: string) => ids.filter(id => scenarios[id].category === category).length;
    assert.deepEqual([ids.length, count('benign'), count('defect'), count('mixed')], [12, 4, 4, 4]);
  });

  test('benign scenarios have no defect; defect and mixed scenarios have one', () => {
    for (const id of ids) {
      const scenario = scenarios[id];
      assert.equal('defect' in scenario, scenario.category !== 'benign', id);
      if (scenario.category === 'defect') assert.equal(scenario.ui, 'original', `${id}: a defect scenario has no UI change`);
    }
  });

  test('every starting test, probe and protected check exists', () => {
    for (const [file, list] of Object.entries(startingTests)) {
      assert.ok(fs.existsSync(file), file);
      for (const check of list.checks) assert.ok(check in contracts, `${file}: ${check}`);
    }
    for (const probe of Object.values(probes)) assert.ok(fs.existsSync(probe), probe);
  });

  test('every mirrored fault targets the requirement its defect violates', () => {
    for (const id of ids) {
      const scenario = scenarios[id];
      if (!('defect' in scenario)) continue;
      const violated: readonly string[] = scenario.requirements;
      for (const fault of mirrors[scenario.defect]) assert.ok(violated.includes(faults[fault].requirement), `${id}: ${fault}`);
    }
  });

  test('gateCase: faults cover every protected requirement; hold-out removes only the mirrors', () => {
    for (const id of ids) {
      const full = gateCase(id, 'candidate.spec.ts');
      const covered = new Set(Object.values(full.faults).map(f => f.requirement));
      for (const requirement of requirementsOf(full.protected, contracts)) assert.ok(covered.has(requirement), `${id}: no fault for ${requirement}`);
      const scenario = scenarios[id];
      const held = Object.keys(gateCase(id, 'candidate.spec.ts', { holdout: true }).faults);
      const expected = Object.keys(full.faults).filter(f => !('defect' in scenario) || !mirrors[scenario.defect].some(m => m === f));
      assert.deepEqual(held, expected, id);
    }
  });

  test('gateCase: builds match the protocol (healer sees the defective build in D and M)', () => {
    assert.deepEqual(gateCase('B01', 'x').builds, { healer: { APP_UI: 'relabel', APP_DEFECT: 'none' }, correct: { APP_UI: 'relabel', APP_DEFECT: 'none' } });
    assert.deepEqual(gateCase('M02', 'x').builds, {
      healer: { APP_UI: 'renamed-ids', APP_DEFECT: 'missing-product' },
      correct: { APP_UI: 'renamed-ids', APP_DEFECT: 'none' },
      defective: { APP_UI: 'renamed-ids', APP_DEFECT: 'missing-product' },
    });
  });
});
