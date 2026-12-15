import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

// In development, /api, /uploads and the WebSocket are forwarded to the API server,
// so the website can run on http://localhost:5173 next to the API on :3001.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const api = env.API_URL || 'http://localhost:3001';
  const proxy = {
    '/api': api,
    '/uploads': api,
    '/ws': { target: api.replace(/^http/, 'ws'), ws: true },
  };

  return {
    plugins: [react()],
    server: { port: 5173, proxy },
    preview: { port: 5173, proxy },
    build: { outDir: 'dist', sourcemap: false },
  };
});
