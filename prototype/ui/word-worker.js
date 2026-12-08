import mammoth from 'mammoth';
import { zipSync } from 'fflate';
import { serveOfficeDocument } from './office-worker.js';

function imageFingerprint(bytes, type) {
  if (bytes.length < 4) return `${type}:${bytes.join(',')}`;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const last = bytes.length - 4;
  const samples = Array.from({ length: 5 }, (_, index) => view.getUint32(Math.floor(last * index / 4)));
  return [type, bytes.length, ...samples].join(':');
}

function equalImageBytes(left, right) {
  for (let offset = 0; offset < left.length; offset++) {
    if (left[offset] !== right[offset]) return false;
  }
  return true;
}

serveOfficeDocument(async files => {
  // Mammoth takes an archive. Store the bounded entries without recompressing them.
  const archive = zipSync(files, { level: 0 });
  const images = [];
  const imageIndexes = new Map();
  const convertImage = mammoth.images.imgElement(async image => {
    if (!/^image\/(?:png|jpeg|gif|webp)$/i.test(image.contentType)) return {};
    // Mammoth's browser build can return a typed array despite the method name.
    const data = await image.readAsArrayBuffer();
    const bytes = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    const key = imageFingerprint(bytes, image.contentType);
    const candidates = imageIndexes.get(key) ?? [];
    // The sampled key narrows the lookup. Only byte-for-byte matches share an asset.
    const existing = candidates.find(index => equalImageBytes(bytes, new Uint8Array(images[index].bytes)));
    if (existing !== undefined) return { 'data-word-image': String(existing) };

    const { buffer, byteOffset, byteLength } = bytes;
    const imageBytes = byteOffset === 0 && byteLength === buffer.byteLength
      ? buffer
      : buffer.slice(byteOffset, byteOffset + byteLength);
    const index = images.push({ type: image.contentType, bytes: imageBytes }) - 1;
    candidates.push(index);
    imageIndexes.set(key, candidates);
    return { 'data-word-image': String(index) };
  });
  const result = await mammoth.convertToHtml({ arrayBuffer: archive.buffer }, { externalFileAccess: false, convertImage });
  return { html: result.value, images };
}, { transfer: ({ images }) => [...new Set(images.map(image => image.bytes))] });
