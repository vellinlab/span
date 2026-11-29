import { defineConfig } from 'vite';
import { cp } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pdfResources = dirname(fileURLToPath(import.meta.resolve('pdfjs-dist/package.json')));

export default defineConfig({
  base: './',
  esbuild: { jsx: 'automatic' },
  plugins: [{
    name: 'span-pdf-resources',
    apply: 'build',
    async writeBundle(output) {
      await Promise.all(['cmaps', 'standard_fonts'].map(directory =>
        cp(resolve(pdfResources, directory), resolve(output.dir, 'pdf', directory), { recursive: true })));
    },
  }],
});
