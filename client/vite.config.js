import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Vite dev server proxies API/docs/health to the Express backend on :4000.
// In production the built `client/dist` is served by Express itself.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:4000',
      '/healthz': 'http://127.0.0.1:4000',
      '/docs': 'http://127.0.0.1:4000',
      '/openapi.json': 'http://127.0.0.1:4000',
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
