import { unzipSync } from 'fflate';

function boundedArchive(data, includeEntry) {
  let expanded = 0;
  let count = 0;
  return unzipSync(data, { filter({ name, originalSize }) {
    expanded += originalSize;
    if (++count > 1000 || originalSize > 24 * 1024 * 1024 || expanded > 48 * 1024 * 1024) {
      throw new Error('文档展开后超出预览大小限制。');
    }
    if (name.split('/').some(part => ['__proto__', 'constructor', 'prototype', '..'].includes(part))) {
      throw new Error('文档包含无效的内部路径。');
    }
    return includeEntry(name);
  } });
}

export function serveOfficeDocument(parse, { includeEntry = () => true, transfer = () => [] } = {}) {
  self.onmessage = async ({ data: bytes }) => {
    try {
      const files = boundedArchive(bytes, includeEntry);
      const result = await parse(files);
      postMessage(result, transfer(result));
    } catch (error) {
      postMessage({ error: String(error.message || error) });
    }
  };
}
