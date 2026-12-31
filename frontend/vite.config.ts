import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// In development the API runs on :8000 (uvicorn); on Vercel it is served from /api on the same domain.
export default defineConfig({
  plugins: [react()],
  // which site this build is (src/lib/sites.ts): Vercel's production address of the project, empty on a laptop
  define: { __SITE_HOST__: JSON.stringify(process.env.VERCEL_PROJECT_PRODUCTION_URL ?? process.env.SITE_HOST ?? '') },
  server: { port: 5173, proxy: { '/api': `http://127.0.0.1:${process.env.API_PORT ?? 8000}` } },
  worker: { format: 'es' },
  build: { chunkSizeWarningLimit: 1500, sourcemap: false },
});
