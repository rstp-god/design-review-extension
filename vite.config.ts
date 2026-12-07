import path from 'node:path'
import { crx } from '@crxjs/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import manifest from './manifest.config.ts'

/**
 * `VITE_E2E=1` puts the Playwright build with its extra permissions and hooks in `dist-e2e/`.
 * The production archive is created after the content script build.
 */
const isE2E = process.env.VITE_E2E === '1'

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, 'src'),
      '@tests': path.resolve(import.meta.dirname, 'tests'),
    },
  },
  plugins: [react(), tailwindcss(), crx({ manifest })],
  build: {
    outDir: isE2E ? 'dist-e2e' : 'dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        issueForm: path.resolve(import.meta.dirname, 'src/issue/index.html'),
        report: path.resolve(import.meta.dirname, 'report.html'),
      },
    },
  },
  server: {
    cors: {
      origin: [/chrome-extension:\/\//],
    },
  },
})
