/**
 * Spike only: compares Quick Mode's attribution with the owner each request names (?owner=<test title>).
 * Usage: node --import tsx quick/spike/attribution/check.ts <attribution.json>
 */
import fs from 'node:fs';
import { attribute, type Strategy } from '../../attribution.js';

interface Data {
  windows: { id: string; slot: number; start: number; end: number }[];
  tests: { id: string; title: string }[];
  requests: { t: number; slot: number; url: string }[];
}
const data = JSON.parse(fs.readFileSync(process.argv[2]!, 'utf8')) as Data;
const name = new Map(data.tests.map(t => [t.id, t.title.split(' › ').at(-1)!]));
const labelled = data.requests.map(r => ({ r, owner: new URL(r.url).searchParams.get('owner') })).filter(x => x.owner);
console.log(`labelled requests: ${labelled.length} (of ${data.requests.length} intercepted)`);
for (const strategy of ['window', 'latest-started'] as Strategy[]) {
  for (const marginMs of [0, 10, 25, 50, 150]) {
    let correct = 0, wrong = 0, unattributed = 0;
    const rows: string[] = [];
    for (const { r, owner } of labelled) {
      const a = attribute(r.t, r.slot, data.windows, { strategy, marginMs });
      const got = a.test ? name.get(a.test) : undefined;
      const verdict = got === undefined ? 'UNATTRIBUTED' : got === owner ? 'correct' : 'WRONG';
      if (verdict === 'correct') correct++; else if (verdict === 'WRONG') wrong++; else unattributed++;
      if (verdict !== 'correct') rows.push(`    ${verdict.padEnd(12)} owner=${owner} got=${got ?? '-'} ${a.test === undefined ? `(${a.reason}; near ${a.near.map(n => name.get(n)).join(', ')})` : ''}`);
    }
    console.log(`  ${strategy}, margin ${marginMs} ms: correct ${correct}, wrong ${wrong}, unattributed ${unattributed}`);
    rows.forEach(r => console.log(r));
  }
}
