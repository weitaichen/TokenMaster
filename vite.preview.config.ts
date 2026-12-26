import { resolve } from 'node:path'
import { defineConfig } from 'vite'

/**
 * Serves the renderer standalone against the stub bridge in preview.ts, so the
 * interactive behaviour — drag, rename, click-to-open — can be driven in a
 * normal browser instead of only inside the Electron window.
 *
 * Separate from electron.vite.config.ts: this entry never ships.
 */
export default defineConfig({
  root: resolve('src/renderer'),
  resolve: {
    alias: {
      '@core': resolve('src/core'),
      '@shared': resolve('src/shared'),
    },
  },
  server: {
    open: '/preview.html',
  },
})
