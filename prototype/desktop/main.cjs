const { app, BrowserWindow, ClipboardItem, clipboard, dialog, ipcMain, shell } = require('electron');
const { spawn } = require('node:child_process');
const { mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } = require('node:fs/promises');
const { release } = require('node:os');
const { createInterface } = require('node:readline');
const path = require('node:path');
const { acpChildHistory, prepareAcpHttp } = require('./acp-http.cjs');
const { kiloGoal } = require('./kilo-goals.cjs');
const { saveWorkspaceText } = require('./workspace-save.cjs');

const root = path.resolve(__dirname, '..');
const binary = process.platform === 'win32' ? 'span-workbench-core.exe' : 'span-workbench-core';
const demo = process.argv.includes('--demo');
const requestedTerminalRenderer = app.commandLine.getSwitchValue('terminal-renderer');
const allowed = new Set([
  'agent.start', 'agent.send', 'agent.close', 'agent.kiloGoal', 'agent.acpChildHistory',
  'terminal.start', 'terminal.write', 'terminal.resize', 'terminal.ack', 'terminal.close',
  'files.list', 'files.preview', 'files.save',
]);
const terminalEvents = new Set(['terminal', 'terminal-error', 'terminal-closed']);
const maxClipboardLength = 64 * 1024 * 1024;
const maxRichClipboardBytes = 1024 * 1024;
const maxScreenshotBytes = 4 * 1024 * 1024;
const imageExtensions = ['png', 'jpg', 'jpeg', 'gif', 'webp'];
const selectedImages = new Set();
const stagedScreenshots = new Set();
const screenshotSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
let screenshotNumber = 0;
let acpHttpConnection;
let agentStart;

function closeAcpHttp(generation) {
  if (acpHttpConnection && (generation === undefined || acpHttpConnection.generation === generation)) {
    acpHttpConnection.controller.abort();
    acpHttpConnection = undefined;
  }
}

const screenshotRoot = () => path.join(app.getPath('userData'), 'screenshots');

function isStoredScreenshot(file) {
  const directory = path.dirname(file);
  return path.dirname(directory) === screenshotRoot() &&
    /^paste-[a-z0-9]{6}$/i.test(path.basename(directory)) &&
    /^截图 \d+\.png$/.test(path.basename(file));
}

async function discardScreenshot(file) {
  if (!stagedScreenshots.has(file)) return;
  await rm(path.dirname(file), { recursive: true, force: true });
  stagedScreenshots.delete(file);
}

function rememberImage(file) {
  const normalized = path.normalize(file);
  if (!imageExtensions.includes(path.extname(normalized).slice(1).toLowerCase())) return;
  selectedImages.delete(normalized);
  selectedImages.add(normalized);
  if (selectedImages.size > 96) selectedImages.delete(selectedImages.values().next().value);
}

app.setName('Span Workbench Preview');
if (process.platform === 'win32') app.commandLine.appendSwitch('disable-lcd-text');
if (process.platform === 'linux' && !app.commandLine.hasSwitch('enable-smooth-scrolling')) {
  app.commandLine.appendSwitch('disable-smooth-scrolling');
}
if (process.env.SPAN_PREVIEW_PROFILE) {
  app.setPath('userData', path.resolve(process.env.SPAN_PREVIEW_PROFILE));
}

let window;
let core;
let closing = false;
let sequence = 0;
let terminalGeneration = null;
let filePreview;
let clipboardRevision = 0;
let dirtyCanvas = 0;
let confirmedClose = false;
const pending = new Map();

function confirmCanvasClose() {
  if (!dirtyCanvas || confirmedClose || !window || window.isDestroyed()) return true;
  confirmedClose = dialog.showMessageBoxSync(window, {
    type: 'warning', message: '画布中还有未保存的修改。',
    buttons: ['继续编辑', '放弃修改并退出'], defaultId: 0, cancelId: 0, noLink: true,
  }) === 1;
  return confirmedClose;
}

function request(method, params) {
  if (!core || core.exitCode !== null || core.stdin.destroyed) {
    return Promise.reject(new Error('Rust 服务未连接。'));
  }
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const expires = setTimeout(() => {
      pending.delete(id);
      reject(new Error('工作台请求超时。'));
    }, 20000);
    pending.set(id, { resolve, reject, expires });
    core.stdin.write(JSON.stringify({ id, method, params }) + '\n', error => {
      if (error) finish(id, error.message);
    });
  });
}

function finish(id, error, payload) {
  const call = pending.get(id);
  if (!call) return;
  pending.delete(id);
  clearTimeout(call.expires);
  if (error) call.reject(new Error(error));
  else call.resolve(payload);
}

function publish(packet) {
  if (packet.event === 'agent-closed') closeAcpHttp(packet.generation);
  if (terminalEvents.has(packet.event) && packet.generation !== terminalGeneration) return;
  if (window && !window.isDestroyed()) window.webContents.send('span:event', packet);
}

function spawnCore() {
  core = spawn(process.env.SPAN_PREVIEW_CORE || path.join(root, 'bin', binary), [], {
    cwd: demo ? path.join(root, 'sample') : app.getPath('home'),
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const input = createInterface({ input: core.stdout, crlfDelay: Infinity });
  input.on('line', line => {
    try {
      const packet = JSON.parse(line);
      if (typeof packet.id === 'number') finish(packet.id, packet.error, packet.result);
      else if (packet.event) publish(packet);
    } catch {
      publish({ event: 'core-error', data: '无法读取 Rust 服务的响应。' });
    }
  });
  core.stdin.on('error', () => {});
  core.on('error', error => publish({ event: 'core-error', data: error.message }));
  core.on('close', () => {
    agentStart = undefined;
    closeAcpHttp();
    for (const id of pending.keys()) finish(id, 'Rust 服务已退出。');
    if (!closing) publish({ event: 'core-error', data: 'Rust 服务已退出。' });
    if (closing) app.quit();
  });
}

function trusted(event) {
  return window && event.sender === window.webContents
    && event.senderFrame === window.webContents.mainFrame;
}

function closeTerminal() {
  if (terminalGeneration === null) return;
  const generation = terminalGeneration;
  terminalGeneration = null;
  request('terminal.close', { generation }).catch(() => {});
}

const previewReadChunk = 512 * 1024;

async function readBinaryPreview(params, current) {
  // The workspace service resolves the path and limits. Only the preview bytes reach the renderer.
  const result = await request('files.previewBinary', params);
  if (!current()) return;
  const { file, kind, mime, limit, limitError } = result;
  if (!file) return result;
  const handle = await open(file, 'r');
  let bytes;
  try {
    const info = await handle.stat();
    if (!current()) return;
    if (!info.isFile()) throw new Error('请选择一个普通文件。');
    if (info.size > limit) throw new Error(limitError);
    const data = new Uint8Array(info.size + 1);
    let length = 0;
    while (length < data.length) {
      if (!current()) return;
      const { bytesRead } = await handle.read(data, length, Math.min(data.length - length, previewReadChunk));
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > limit) throw new Error(limitError);
    if (length > info.size) throw new Error('文件在读取期间发生变化，请重新打开。');
    bytes = data.subarray(0, length);
  } finally {
    await handle.close();
  }
  if (current()) return { kind, mime, data: bytes };
}

ipcMain.on('span:cancel-file-preview', (event, scope) => {
  if (trusted(event) && filePreview?.scope === scope) filePreview = undefined;
});

async function withFilePreview(scope, read) {
  if (!Number.isSafeInteger(scope)) return read(() => true);
  const preview = { scope };
  filePreview = preview;
  try {
    return await read(() => filePreview === preview);
  } finally {
    if (filePreview === preview) filePreview = undefined;
  }
}

ipcMain.handle('span:request', async (event, method, params) => {
  if (!trusted(event) || !allowed.has(method)) throw new Error('无效的工作台请求。');
  if (method === 'files.save') return saveWorkspaceText(params ?? {});
  if (method === 'files.preview' && params?.bytes === true) {
    const { previewScope, ...options } = params;
    return withFilePreview(previewScope, current => readBinaryPreview(options, current));
  }
  if (method === 'agent.start') {
    const start = { generation: params?.generation };
    agentStart = start;
    closeAcpHttp();
    const backend = params?.backend;
    const acpHttp = !demo && (backend === 'kilo' || backend === 'opencode') ? await prepareAcpHttp(params.ssh) : undefined;
    if (start !== agentStart) throw new Error('Agent 连接已切换。');
    if (acpHttp) {
      const controller = new AbortController();
      acpHttpConnection = { ...acpHttp, backend, generation: params.generation, controller, signal: controller.signal };
    }
    try { return await request(method, { ...params, demo, acpHttp }); }
    catch (error) {
      closeAcpHttp(params?.generation);
      throw error;
    }
  }
  if (method === 'agent.close' && Number.isSafeInteger(params?.generation)) {
    if (agentStart?.generation === params.generation) agentStart = undefined;
    closeAcpHttp(params.generation);
  }
  if (method === 'agent.kiloGoal') {
    if (acpHttpConnection?.backend !== 'kilo' || acpHttpConnection.generation !== params?.generation) {
      throw new Error('Kilo 连接已切换。');
    }
    return kiloGoal(acpHttpConnection, params);
  }
  if (method === 'agent.acpChildHistory') {
    if (!acpHttpConnection || acpHttpConnection.generation !== params?.generation) throw new Error('Agent 连接已切换。');
    return acpChildHistory(acpHttpConnection, params);
  }
  if (method === 'terminal.start') {
    const generation = params?.generation;
    if (!Number.isSafeInteger(generation) || generation <= 0) throw new Error('无效的终端标识。');
    terminalGeneration = generation;
    return request(method, params).catch(error => {
      if (terminalGeneration === generation) terminalGeneration = null;
      throw error;
    });
  }
  if (method === 'terminal.close' && params?.generation === terminalGeneration) terminalGeneration = null;
  return request(method, params);
});

ipcMain.on('span:canvas-drafts', (event, count) => {
  if (trusted(event) && Number.isSafeInteger(count) && count >= 0) dirtyCanvas = count;
});

ipcMain.handle('span:pdf-resource', async (event, kind, name) => {
  if (!trusted(event) || typeof name !== 'string' || name.length > 100) throw new Error('无效的 PDF 资源。');
  if (kind === 'cMapUrl' && /^[a-z0-9_-]+\.bcmap$/i.test(name)) {
    return readFile(path.join(root, 'dist', 'pdf', 'cmaps', name));
  }
  if (kind === 'standardFontDataUrl' && /^[a-z0-9_-]+\.(?:ttf|pfb)$/i.test(name)) {
    return readFile(path.join(root, 'dist', 'pdf', 'standard_fonts', name));
  }
  throw new Error('无效的 PDF 资源。');
});

ipcMain.handle('span:workspace', (event, choose) => {
  if (!trusted(event)) throw new Error('无效的工作台请求。');
  if (!choose) return {
    cwd: demo ? path.join(root, 'sample') : app.getPath('home'),
    demo,
    windows: process.platform === 'win32',
    windowsPty: process.platform === 'win32'
      ? { backend: 'conpty', buildNumber: Number(release().split('.')[2]) || undefined }
      : undefined,
    terminalRenderer: ['dom', 'webgl'].includes(requestedTerminalRenderer) ? requestedTerminalRenderer : 'auto',
  };
  return dialog.showOpenDialog(window, { properties: ['openDirectory'] })
    .then(result => result.filePaths[0] ?? null);
});

ipcMain.handle('span:terminal-uses-webgl', async event => {
  if (!trusted(event)) throw new Error('无效的工作台请求。');
  // On Linux Electron returns basic GPU data, which does not identify ANGLE's active renderer.
  if (process.platform === 'linux') return false;
  try {
    const { auxAttributes } = await app.getGPUInfo('complete');
    // Chromium can report WebGL as enabled even when ANGLE is using SwiftShader.
    const renderer = auxAttributes?.glRenderer ?? '';
    return Boolean(renderer) && !auxAttributes?.softwareRendering &&
      !/swiftshader|llvmpipe|softpipe|software rasterizer|microsoft basic render driver/i.test(renderer);
  } catch {
    return false;
  }
});

ipcMain.handle('span:workspace-identity', async (event, directory) => {
  if (!trusted(event) || typeof directory !== 'string' || !path.isAbsolute(directory)
    || directory.length > 8192 || directory.includes('\0')) throw new Error('无效的工作区路径。');
  return process.platform === 'win32' ? realpath(directory).catch(() => directory) : directory;
});

ipcMain.handle('span:choose-files', async event => {
  if (!trusted(event)) throw new Error('无效的工作台请求。');
  const result = await dialog.showOpenDialog(window, { properties: ['openFile', 'multiSelections'] });
  if (result.canceled) return [];
  return result.filePaths.map(file => {
    rememberImage(file);
    return { path: file, name: path.basename(file) };
  });
});

ipcMain.handle('span:stage-screenshot', async (event, bytes) => {
  if (!trusted(event) || !(bytes instanceof ArrayBuffer)) throw new Error('无效的工作台请求。');
  if (bytes.byteLength > maxScreenshotBytes) {
    throw new Error('截图不能超过 4 MiB。');
  }
  const png = Buffer.from(bytes);
  if (!png.subarray(0, screenshotSignature.length).equals(screenshotSignature)) {
    throw new Error('剪贴板中没有可用的 PNG 图片。');
  }
  const root = screenshotRoot();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(path.join(root, 'paste-'));
  const name = `截图 ${++screenshotNumber}.png`;
  const file = path.join(directory, name);
  try {
    await writeFile(file, png, { flag: 'wx', mode: 0o600 });
    stagedScreenshots.add(file);
    if (!window || window.isDestroyed() || closing) {
      await discardScreenshot(file);
      return null;
    }
    return { path: file, name };
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
});

ipcMain.handle('span:discard-screenshot', (event, file) => {
  if (trusted(event)) return discardScreenshot(file);
});

ipcMain.on('span:retain-screenshots', (event, files) => {
  if (!trusted(event) || !Array.isArray(files) || files.length > 6) return;
  for (const file of files) stagedScreenshots.delete(file);
});

ipcMain.handle('span:preview-image', async (event, file, previewScope) => {
  if (!trusted(event) || typeof file !== 'string' || file.includes('\0') || !path.isAbsolute(file) ||
    !imageExtensions.includes(path.extname(file).slice(1).toLowerCase())) throw new Error('无效的图片位置。');
  const normalized = path.normalize(file);
  return withFilePreview(previewScope, async current => {
    const stored = isStoredScreenshot(normalized);
    if (!stored && !selectedImages.has(normalized)) {
      const result = await dialog.showOpenDialog(window, {
        title: '选择会话中的原图',
        defaultPath: path.basename(normalized),
        filters: [{ name: '图片', extensions: imageExtensions }],
        properties: ['openFile'],
      });
      if (!current() || result.canceled) return null;
      if (!result.filePaths[0] || path.normalize(result.filePaths[0]) !== normalized) throw new Error('请选择会话中记录的原图。');
      rememberImage(normalized);
    }
    const cwd = stored ? screenshotRoot() : path.dirname(normalized);
    const options = { cwd, path: path.relative(cwd, normalized), imageOnly: true };
    return Number.isSafeInteger(previewScope) ? readBinaryPreview(options, current) : request('files.preview', options);
  });
});

ipcMain.handle('span:link', (event, url) => {
  if (!trusted(event) || typeof url !== 'string' || url.length > 8192) return;
  const link = new URL(url);
  if (link.protocol === 'https:' || link.protocol === 'http:') return shell.openExternal(link.href);
});

ipcMain.handle('span:copy-text', (event, text) => {
  if (!trusted(event) || typeof text !== 'string' || text.length > maxClipboardLength) {
    throw new Error('无效的剪贴板文本。');
  }
  clipboardRevision++;
  return clipboard.writeText(text);
});

ipcMain.handle('span:copy-rich', async (event, markdown) => {
  if (!trusted(event) || typeof markdown !== 'string') throw new Error('无效的剪贴板文本。');
  if (Buffer.byteLength(markdown, 'utf8') > maxRichClipboardBytes) {
    throw new Error('富文本超出长度限制，请使用 /copy markdown。');
  }
  const revision = ++clipboardRevision;
  const html = await request('clipboard.rich', { markdown });
  if (revision !== clipboardRevision || closing) return false;
  await clipboard.write([new ClipboardItem({ 'text/plain': markdown, 'text/html': html })]);
  return revision === clipboardRevision;
});

app.whenReady().then(() => {
  window = new BrowserWindow({
    title: 'Span · 工作台预览',
    width: 1240,
    height: 840,
    minWidth: 740,
    minHeight: 520,
    autoHideMenuBar: true,
    backgroundColor: '#191919',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#191919', symbolColor: '#e8e9e8', height: 44 },
    ...(process.platform === 'win32' && { icon: path.join(root, 'span.ico') }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.on('close', event => {
    if (!confirmCanvasClose()) event.preventDefault();
  });
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('did-start-navigation', event => {
    if (event.isMainFrame && !event.isSameDocument) {
      filePreview = undefined;
      closeTerminal();
    }
  });
  const publishWindowHidden = () => {
    if (window.isDestroyed()) return;
    window.webContents.send('span:window-hidden', window.isMinimized() || !window.isVisible());
  };
  for (const event of ['minimize', 'restore', 'show', 'hide']) window.on(event, publishWindowHidden);
  window.webContents.on('did-finish-load', publishWindowHidden);
  window.webContents.on('render-process-gone', () => {
    filePreview = undefined;
    closeTerminal();
  });
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
  spawnCore();
  window.loadFile(path.join(root, 'dist/index.html'));
});

app.on('window-all-closed', () => app.quit());
let cleaningScreenshots = false;
app.on('will-quit', event => {
  if (cleaningScreenshots || !stagedScreenshots.size) return;
  event.preventDefault();
  cleaningScreenshots = true;
  Promise.allSettled([...stagedScreenshots].map(discardScreenshot)).then(() => app.quit());
});
app.on('before-quit', event => {
  if (!confirmCanvasClose()) {
    event.preventDefault();
    return;
  }
  if (closing || !core || core.exitCode !== null || core.stdin.destroyed) return;
  event.preventDefault();
  closing = true;
  core.stdin.end();
  setTimeout(() => {
    if (core.exitCode === null) core.kill();
    app.quit();
  }, 1200).unref();
});
