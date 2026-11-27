import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const host = process.env.TAURI_DEV_HOST;

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: 'ws', host, port: 1421 } : undefined,
    watch: { ignored: ['**/src-tauri/**', '**/core/**', '**/target/**'] },
  },
  build: {
    // WebView2 on Windows 10/11 is Chromium
    target: 'chrome120',
    minify: 'oxc',
    sourcemap: false,
  },
});
