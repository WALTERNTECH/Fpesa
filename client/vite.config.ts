import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * A stamp for the build the page is actually running.
 *
 * An installed app keeps the JavaScript it booted with, so "is this the new
 * version?" was unanswerable from the outside — a trader and I spent several
 * rounds unable to tell a missing feature from a stale page. Now the app says
 * which build it is, and that question is settled by reading it.
 */
const BUILD = new Date()
  .toISOString()
  .slice(0, 16)
  .replace('T', ' ');

export default defineConfig({
  define: { __BUILD__: JSON.stringify(BUILD) },
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://localhost:10000', changeOrigin: true },
      '/ws': { target: 'ws://localhost:10000', ws: true },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: {
          charts: ['lightweight-charts'],
          react: ['react', 'react-dom'],
        },
      },
    },
  },
});
