import { defineConfig } from 'vite';
import { cp } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pdfResources = dirname(fileURLToPath(import.meta.resolve('pdfjs-dist/package.json')));
const excelSource = dirname(fileURLToPath(import.meta.resolve('read-excel-file/package.json')));

export default defineConfig({
  base: './',
  esbuild: { jsx: 'automatic' },
  // The packaged file:// page starts workers from blobs. Keep grammar imports in that script.
  worker: { rollupOptions: { output: { inlineDynamicImports: true } } },
  resolve: {
    // Use the pinned parser with entries already expanded and checked by the Office worker.
    alias: {
      'span-excel-contents': resolve(excelSource, 'modules/xlsx/parseSpreadsheetContents.js'),
      'span-excel-xml': resolve(excelSource, 'modules/xml/parseXml.js'),
    },
  },
  plugins: [{
    name: 'span-pdf-resources',
    apply: 'build',
    async writeBundle(output) {
      await Promise.all(['cmaps', 'standard_fonts'].map(directory =>
        cp(resolve(pdfResources, directory), resolve(output.dir, 'pdf', directory), { recursive: true })));
    },
  }],
});
