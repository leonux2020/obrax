import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import pwaBrand from './plugins/pwa-brand.js';

export default defineConfig(({ mode }) => ({
  // Relative base => the same build works at a domain root or in a sub-path (GitHub Pages).
  base: './',
  plugins: [react(), pwaBrand()],
  esbuild:
    mode === 'production'
      ? { drop: ['console', 'debugger'], legalComments: 'none' }
      : { legalComments: 'none' },
  build: {
    target: 'es2019',
    sourcemap: false, // never ship source maps: protects proprietary logic
    minify: 'esbuild',
    cssMinify: true,
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 700,
    rollupOptions: {
      output: {
        // The two heaviest, most STABLE parts of the app get their own files: the translations (~500 KB of text) and React itself. They change far less than the
        // screens, so the browser / service worker keep them across updates and the entry chunk only re-downloads the code that really changed.
        manualChunks(id) {
          if (/[\\/]src[\\/]lib[\\/]dict(_[^\\/]+|\d*)\.js$/.test(id)) return 'dictionaries';
          if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return 'react-vendor';
        },
      },
    },
  },
  // Fixed dev port so the Google OAuth "Authorized JavaScript origin" (http://localhost:3000) always matches.
  server: { port: 3000, strictPort: true },
  preview: { port: 3000, strictPort: true },
  test: {
    environment: 'node',
    // Tests must not depend on a developer's .env.local: Google is unconfigured unless a test stubs it.
    env: { VITE_GOOGLE_CLIENT_ID: '' },
    testTimeout: 20_000, // the background sync waits for its 5 s debounce in the App tests
    pool: 'threads', // the default forks pool is unstable on some Node 18 setups
    include: ['tests/**/*.test.js'],
    setupFiles: ['tests/setup/no-icon-fetch.js', 'tests/setup/device-env.js'],
  },
}));
