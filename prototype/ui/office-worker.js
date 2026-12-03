import { unzipSync, zipSync } from 'fflate';

function boundedArchive(data) {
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
    return true;
  } });
}

function officeArchive(data, validate) {
  const files = boundedArchive(data);
  validate?.(files);
  // Hand the parser only the entries whose actual decompressed sizes were bounded.
  return zipSync(files, { level: 0 });
}

export function serveOfficeDocument(parse, validate, transfer) {
  self.onmessage = async ({ data: bytes }) => {
    try {
      const result = await parse(officeArchive(bytes, validate));
      postMessage(result, transfer?.(result) ?? []);
    } catch (error) {
      postMessage({ error: String(error.message || error) });
    }
  };
}
