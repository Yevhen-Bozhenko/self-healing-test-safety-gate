/** The healer prompt as prepare writes it, for every scenario (pilot findings B01-2 and D03-1). */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { requirementsOf } from '../gate/classify.js';
import { defectReportPath } from '../gate/verify.js';
import { faults } from '../oracle/faults.js';
import { contracts, requirements, type RequirementId } from '../oracle/requirements.js';
import { scenarios, startingTests, type ScenarioId } from '../oracle/scenarios.js';
import { healerPrompt } from './runner.js';

const doc = fs.readFileSync('docs/healer-prompt.md', 'utf8');
const ids = Object.keys(scenarios) as ScenarioId[];
const promptOf = (id: ScenarioId) => healerPrompt(doc, scenarios[id].test);

test('each prompt lists exactly the requirements its test protects, with their frozen texts', () => {
  for (const id of ids) {
    const { test: spec } = scenarios[id];
    const listed = [...promptOf(id).matchAll(/^- (REQ-\d{3}): (.*)$/gm)].map(m => [m[1], m[2]]);
    const expected = requirementsOf(startingTests[spec], contracts).map(r => [r, requirements[r as RequirementId]]);
    assert.deepEqual(listed, expected, id);
    // No other requirement ID anywhere: not in the defect-report or skip instructions either.
    const named = new Set(promptOf(id).match(/REQ-\d{3}/g));
    assert.deepEqual([...named].sort(), expected.map(([r]) => r).sort(), `${id}: requirement IDs named`);
  }
});

test('the prompt depends on the test only, so it reveals no scenario, build, defect, fault or expected outcome', () => {
  const secrets = [
    ...ids, 'benign', 'defect scenario', 'mixed',
    'relabel', 'renamed-ids', 'moved-summary', 'testids', 'wrong-total', 'missing-product', 'unsaved-order', 'email-accepted',
    ...Object.keys(faults), 'APP_UI', 'APP_DEFECT', 'hold-out', 'mirror',
  ];
  for (const id of ids) {
    const prompt = promptOf(id);
    for (const secret of secrets) assert.ok(!prompt.includes(secret), `${id}: the prompt names "${secret}"`);
    // Scenarios that share a test get the same prompt (B01, B03, D03, M01, M03 all repair the checkout test).
    for (const other of ids.filter(o => scenarios[o].test === scenarios[id].test)) assert.equal(promptOf(other), prompt, `${id} vs ${other}`);
  }
});

test('the prompt keeps the test\'s own checks, adds none, and permits exactly the defect report beside the test', () => {
  for (const spec of Object.keys(startingTests) as (keyof typeof startingTests)[]) {
    const prompt = healerPrompt(doc, spec);
    assert.match(prompt, /that the test already calls, and make sure each one still runs/);
    assert.match(prompt, /Do not add checks, actions or\nsteps for requirements this test does not protect\./);
    assert.doesNotMatch(prompt, /checkDisplayedTotal|checkPersistedOrder|checkInvalidEmailRejected/, 'no fixed list of checks');
    const report = defectReportPath(spec);
    assert.ok(prompt.includes(`you may also create ${report}.`), `${spec}: the defect report is permitted`);
    assert.ok(prompt.includes(`write ${report}:`), spec);
    assert.match(prompt, /\{"requirement": "<ID>", "evidence": "<the CONTRACT VIOLATED line, quoted exactly>"\}/);
    assert.match(prompt, /<ID> is the requirement from the list above that the failure names/);
    assert.match(prompt, /copied exactly\. Do not write a report without one\./);
    assert.match(prompt, /test\.skip\(true, '<ID>: <reason>'\)/);
    assert.doesNotMatch(prompt, /<tests\//, 'every placeholder is filled in');
  }
});
