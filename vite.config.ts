import { defineConfig } from 'vite';

// 开发时把 API 和音频转发给本地 server/server.js（npm start）
export default defineConfig({
  server: {
    proxy: {
      '/api': 'http://localhost:8080',
      '/audio': 'http://localhost:8080',
    },
  },
});
