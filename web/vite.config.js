import { defineConfig } from 'vite';

// Relative base so the site works at https://<user>.github.io/<repo>/ and locally.
export default defineConfig({
  base: './',
  build: { chunkSizeWarningLimit: 1500 },
});
