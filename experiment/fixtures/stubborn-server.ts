/**
 * Fixture: an HTTP server that ignores stop signals.
 *
 *   stubborn-server.ts <port>            serve until killed
 *   stubborn-server.ts <port> --detach   start a detached copy, print its PID and exit, leaving the copy on the port
 */
import { spawn } from 'node:child_process';
import http from 'node:http';

const port = Number(process.argv[2]);
if (!Number.isInteger(port)) throw new Error('usage: stubborn-server.ts <port> [--detach]');

if (process.argv.includes('--detach')) {
  const copy = spawn(process.execPath, [...process.execArgv, import.meta.filename, String(port)], { detached: true, stdio: 'ignore', windowsHide: true });
  copy.unref();
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break;
    } catch {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  console.log(`left behind: ${copy.pid}`);
  process.exit(0);
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => console.log(`ignored ${signal}`));
http.createServer((_req, res) => res.end('ok')).listen(port, '127.0.0.1', () => console.log(`listening on ${port}`));
