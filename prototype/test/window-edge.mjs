import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const winDriver = fileURLToPath(new URL('./window-edge-win.ps1', import.meta.url));

export async function windowsFullWindowDrag(mode = 'Read') {
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-File', winDriver, '-FullWindowDrag', mode], { timeout: 15_000 });
  const state = stdout.trim();
  if (!['On', 'Off'].includes(state) || (mode !== 'Read' && state !== mode)) {
    throw new Error(`Unexpected desktop full-window drag setting after ${mode}: ${state}`);
  }
  return state;
}

async function windowGeometry(app) {
  return app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    const handle = window.getNativeWindowHandle();
    return { id: process.platform === 'win32' ? String(handle.readBigUInt64LE()) : String(handle.readUInt32LE()),
      ...window.getContentBounds() };
  });
}

export async function dragWindowEdge(app, distance, holdMs = 45) {
  const { id, x, y, width, height } = await windowGeometry(app);
  if (process.platform === 'win32') {
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-File', winDriver, '-Handle', id, '-Distance',
      String(distance), '-HoldMs', String(holdMs)]);
    const [finalMoveAt, releaseAt] = stdout.trim().split(/\s+/).map(Number);
    if (!Number.isSafeInteger(finalMoveAt) || !Number.isSafeInteger(releaseAt) || finalMoveAt <= 0 || releaseAt <= finalMoveAt) {
      throw new Error('The resize driver did not timestamp the final mouse move and release.');
    }
    return { finalMoveAt, releaseAt };
  }
  const start = x + width - 8;
  const center = String(y + Math.floor(height / 2));
  // Openbox handles Alt + right-button drag from this side of the frame.
  const commands = ['windowactivate', '--sync', id, 'mousemove', String(start), center, 'keydown', 'Alt', 'mousedown', '3', 'sleep', '0.045'];
  const move = offset => commands.push('mousemove', String(start + offset), center, 'sleep', '0.045');
  move(3 * Math.sign(distance));
  for (let step = 1; step <= 6; step++) move(Math.round(distance * step / 6));
  await run('xdotool', [...commands, 'mouseup', '3', 'keyup', 'Alt']);
}

export async function captureWindowDesktop(app, path) {
  const { id, x, y, width, height } = await windowGeometry(app);
  if (process.platform === 'win32') {
    await run('powershell.exe', ['-NoProfile', '-File', winDriver, '-Handle', id, '-Screenshot', path]);
  } else {
    await run('import', ['-window', 'root', '-crop', `${width}x${height}+${x}+${y}`, '+repage', path]);
  }
}
