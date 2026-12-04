import mammoth from 'mammoth';
import { zipSync } from 'fflate';
import { serveOfficeDocument } from './office-worker.js';

serveOfficeDocument(async files => {
  // Mammoth takes an archive. Store the bounded entries without recompressing them.
  const archive = zipSync(files, { level: 0 });
  const result = await mammoth.convertToHtml({ arrayBuffer: archive.buffer }, { externalFileAccess: false });
  return { html: result.value };
});
