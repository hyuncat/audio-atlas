import { defineConfig } from 'astro/config';
import { LocalLibrary } from './scripts/local/server.mjs';

export default defineConfig({
  output: 'static',
  vite: {
    worker: { format: 'es' },
    plugins: [LocalLibrary.plugin()],
    // The tokenizer ships as standalone browser ESM. Its development URL can stay stable across rebuilds.
    optimizeDeps: { exclude: ['@huggingface/tokenizers'] },
    server: {
      proxy: {
        '^/__ollama/chat$': {
          target: 'http://127.0.0.1:11434',
          changeOrigin: true,
          rewrite: () => '/api/chat',
        },
      },
    },
  },
  devToolbar: { enabled: false },
});
