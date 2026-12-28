import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'node:path';

export default defineConfig({
  root: path.resolve(__dirname, 'src/renderer'),
  base: './',
  plugins: [react()],
  build: { outDir: path.resolve(__dirname, 'dist/renderer'), emptyOutDir: true },
  server: { port: 5173, strictPort: true },
  test: { root: __dirname, include: ['tests/**/*.test.ts'] }
});
