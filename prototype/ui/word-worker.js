import mammoth from 'mammoth';
import { serveOfficeDocument } from './office-worker.js';

serveOfficeDocument(async archive => {
  const result = await mammoth.convertToHtml({ arrayBuffer: archive.buffer }, { externalFileAccess: false });
  return { html: result.value };
});
