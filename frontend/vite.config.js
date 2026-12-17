import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    // En desarrollo, /api apunta al backend local (npm run dev en /backend, puerto 8080)
    proxy: { '/api': 'http://localhost:8080' },
  },
});
