import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
export default defineConfig({
  root: path.resolve(__dirname),
  base: process.env.VITE_STATIC_DEMO ? './' : '/',
  plugins: [react()],
  resolve: { alias: { '@shared': path.resolve(__dirname, '../shared') } },
  server: { proxy: { '/api': 'http://localhost:8080' } },
  build: { outDir: path.resolve(__dirname, process.env.VITE_STATIC_DEMO ? 'dist-preview' : 'dist'), emptyOutDir: true },
});
