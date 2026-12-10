import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// The Go server embeds apps/dashboard/web. Production files land there.
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: '../web',
    emptyOutDir: true,
    sourcemap: false,
    assetsDir: 'assets',
  },
})
