import { resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const here = import.meta.dirname;

export default defineConfig({
  // Relative base so the dashboard works under any dashboard.basePath.
  base: './',
  plugins: [react(), tailwindcss()],
  build: {
    outDir: resolve(here, '../core-server/public/dashboard'),
    emptyOutDir: true,
    target: 'es2020',
    sourcemap: false,
    modulePreload: { polyfill: false },
  },
  server: {
    // `pnpm dev` here + an example server on :3000 for local UI development.
    proxy: { '/api': 'http://localhost:3000' },
  },
});
