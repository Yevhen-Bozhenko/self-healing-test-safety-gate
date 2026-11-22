/**
 * Shows what the demo app actually saved: the orders and the order history log.
 * It reads the files on its own, without using code from oracle/ or gate/,
 * so a bug in those folders can't hide here too.
 *
 * Usage: npm run adjudicate -- <APP_DATA_DIR>
 */
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
if (!dir) {
  console.error('Usage: npm run adjudicate -- <APP_DATA_DIR>');
  process.exit(2);
}

const read = (file: string): string => {
  const full = path.join(dir, file);
  return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : '';
};

console.log('# Persisted orders (orders.json)');
console.log(read('orders.json').trim() || '(none)');
console.log('\n# Order audit log (audit.jsonl)');
const entries = read('audit.jsonl').split('\n').filter(Boolean);
console.log(entries.length ? entries.join('\n') : '(none)');
