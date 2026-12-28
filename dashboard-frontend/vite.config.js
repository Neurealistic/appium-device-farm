import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  // Dev-only: proxy the farm API/stream to the running Appium device-farm server
  // so `npm run dev` reaches real devices. Ignored by the production build.
  server: {
    proxy: {
      '/device-farm': {
        target: process.env.DEVICE_FARM_TARGET || 'http://127.0.0.1:4723',
        changeOrigin: true,
      },
    },
  },
  build: {
    assetsDir: './device-farm/ui-assets',
  },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
  },
});
