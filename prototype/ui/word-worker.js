import mammoth from 'mammoth';
import { zipSync } from 'fflate';
import { serveOfficeDocument } from './office-worker.js';

serveOfficeDocument(async files => {
  // Mammoth takes an archive. Store the bounded entries without recompressing them.
  const archive = zipSync(files, { level: 0 });
  const images = [];
  const convertImage = mammoth.images.imgElement(async image => {
    if (!/^image\/(?:png|jpeg|gif|webp)$/i.test(image.contentType)) return {};
    // Mammoth's browser build can return a typed array despite the method name.
    const data = await image.readAsArrayBuffer();
    let bytes = data;
    if (ArrayBuffer.isView(data)) {
      const { buffer, byteOffset, byteLength } = data;
      bytes = byteOffset === 0 && byteLength === buffer.byteLength
        ? buffer
        : buffer.slice(byteOffset, byteOffset + byteLength);
    }
    const index = images.push({ type: image.contentType, bytes }) - 1;
    return { 'data-word-image': String(index) };
  });
  const result = await mammoth.convertToHtml({ arrayBuffer: archive.buffer }, { externalFileAccess: false, convertImage });
  return { html: result.value, images };
}, { transfer: ({ images }) => [...new Set(images.map(image => image.bytes))] });
