const { randomUUID } = require('node:crypto');
const { link, lstat, open, realpath, rename, rm } = require('node:fs/promises');
const path = require('node:path');

const textLimit = 256 * 1024;
const saving = new Set();

function within(root, file) {
  const relative = path.relative(root, file);
  return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function readOriginal(file) {
  const info = await lstat(file);
  if (!info.isFile()) throw new Error('请选择工作区中的普通文件。');
  const handle = await open(file, 'r');
  try {
    const bytes = Buffer.alloc(textLimit + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    return { bytes: bytes.subarray(0, length), mode: info.mode };
  } finally {
    await handle.close();
  }
}

async function saveWorkspaceText({ cwd, path: name, original, text }) {
  if (typeof cwd !== 'string' || typeof name !== 'string' || typeof text !== 'string' ||
      (original !== null && typeof original !== 'string') || text.includes('\0') || !name ||
      name.includes('\0') || path.isAbsolute(name) || path.parse(name).root ||
      (process.platform === 'win32' && name.includes(':'))) {
    throw new Error('请输入工作区内的文件名。');
  }
  if (typeof original === 'string' && original.includes('\0')) throw new Error('无法编辑此文件。');
  if (Buffer.byteLength(text) > textLimit || (original !== null && Buffer.byteLength(original) > textLimit)) {
    throw new Error('画布支持不超过 256 KiB 的文本。');
  }
  const root = await realpath(cwd);
  const requested = path.resolve(root, name);
  if (!within(root, requested)) throw new Error('路径超出工作区。');
  const directory = await realpath(path.dirname(requested));
  const file = path.join(directory, path.basename(requested));
  if (!within(root, file)) throw new Error('路径超出工作区。');
  const key = process.platform === 'win32' ? file.toLowerCase() : file;
  if (saving.has(key)) throw new Error('该文件正在保存。');
  saving.add(key);
  const temporary = path.join(directory, `.span-${randomUUID()}.tmp`);
  let ownsTemporary = false;
  try {
    const existing = original === null ? null : await readOriginal(file);
    const expected = original === null ? null : Buffer.from(original);
    if (existing && !existing.bytes.equals(expected)) throw new Error('文件已被外部修改。请保留画布草稿并另存副本。');
    const writer = await open(temporary, 'wx', existing ? existing.mode & 0o777 : 0o666);
    ownsTemporary = true;
    try {
      await writer.writeFile(text, 'utf8');
      if (existing) await writer.chmod(existing.mode & 0o777);
      await writer.sync();
    } finally {
      await writer.close();
    }
    if (existing) {
      const latest = await readOriginal(file);
      if (!latest.bytes.equals(expected)) throw new Error('文件已被外部修改。请保留画布草稿并另存副本。');
      await rename(temporary, file);
    } else {
      try {
        await link(temporary, file);
      } catch (error) {
        if (error.code === 'EEXIST') throw new Error('同名文件已存在，请换一个文件名。');
        throw error;
      }
    }
    return true;
  } finally {
    if (ownsTemporary) await rm(temporary, { force: true }).catch(() => {});
    saving.delete(key);
  }
}

module.exports = { saveWorkspaceText };
