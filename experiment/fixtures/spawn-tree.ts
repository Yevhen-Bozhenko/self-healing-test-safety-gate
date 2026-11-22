/** Fixture: starts a child, prints its PID, then waits forever. */
import { spawn } from 'node:child_process';

const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
console.log(`grandchild: ${grandchild.pid}`);
setInterval(() => {}, 1000);
