import { resolve } from 'node:path';
import { defineConfig } from 'vite';

const here = import.meta.dirname;

export default defineConfig({
  build: {
    outDir: resolve(here, '../core-server/public'),
    emptyOutDir: false,
    target: 'es2020',
    sourcemap: false,
    lib: {
      entry: resolve(here, 'src/main.ts'),
      name: 'ChatbotWidgetBundle',
      formats: ['iife'],
      fileName: () => 'widget.js',
    },
  },
});
