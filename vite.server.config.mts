// Build do servidor web (src/server) para o Node: ESM em out/server/.
//   index.mjs        o servidor
//   kokoroChild.mjs  o processo filho do Kokoro (child_process.fork), que precisa ser um arquivo à parte
// As dependências (yaml, transformers, kokoro-js, onnxruntime) ficam de fora do bundle e são lidas do
// node_modules em tempo de execução (o kokoro-js lê as vozes de node_modules/kokoro-js/voices).
import { defineConfig } from 'vite';

export default defineConfig({
  publicDir: false,
  build: {
    ssr: true,
    outDir: 'out/server',
    emptyOutDir: true,
    target: 'node24',
    sourcemap: true,
    minify: false,
    rollupOptions: {
      input: {
        index: 'src/server/index.ts',
        kokoroChild: 'src/core/voice/kokoroChild.ts',
      },
      external: ['@huggingface/transformers', 'kokoro-js', 'onnxruntime-node'],
      output: { format: 'es', entryFileNames: '[name].mjs', chunkFileNames: 'chunks/[name]-[hash].mjs' },
    },
  },
  ssr: {
    // Tudo do node_modules fica externo (padrão do Vite no build SSR).
    noExternal: [],
  },
});
