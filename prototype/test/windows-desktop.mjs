import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const desktopDriver = fileURLToPath(new URL('./scroll-win.ps1', import.meta.url));

export function windowsDesktopDriver(handle, { x, y, width, height }) {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', desktopDriver,
    '-Handle', handle, '-X', x, '-Y', y, '-Width', width, '-Height', height].map(String),
  { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  let fault;
  for (const emitter of [child, child.stdin]) emitter.on('error', error => { fault = error; });
  return {
    async request(command) {
      if (command) child.stdin.write(command + '\n');
      const line = await output.next();
      if (line.done) throw fault ?? new Error('The Windows desktop driver exited.');
      return JSON.parse(line.value);
    },
    close: () => child.stdin.end(),
  };
}
