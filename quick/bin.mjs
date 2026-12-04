#!/usr/bin/env node
// Entry point for `npx github:Yevhen-Bozhenko/self-healing-test-safety-gate quick`.
import { register } from 'tsx/esm/api';

const [command, ...args] = process.argv.slice(2);
if (command !== 'quick') {
  process.stderr.write('Usage: safety-gate quick [options]   (run "safety-gate quick --help" for options)\n');
  process.exit(2);
}
register();
const { run } = await import('./cli.ts');
await run(args);
