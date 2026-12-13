// Plugins do Vite da interface web (vite.web.config.mts).
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Plugin } from 'vite';
import { ISOLATION_HEADERS } from './src/server/csp';
import { createVoiceAssets } from './src/server/voiceAssets';

// Arquivos do VAD (detector de fala da interface): o worklet e o modelo Silero v5 do vad-web e o
// WebAssembly do onnxruntime-web. Saem do node_modules e ficam em /vad/ (servidos pelo Vite em dev,
// copiados para out/renderer/vad no build). Nada vem de CDN.
// O onnxruntime-web precisa ser o mesmo que o vad-web carrega (a cópia aninhada, 1.31), porque o
// .wasm tem de bater com o JS do onnxruntime.
export function vadAssets(): Plugin {
  const vadDir = path.dirname(createRequire(import.meta.url).resolve('@ricky0123/vad-web'));
  const ortDir = path.dirname(createRequire(path.join(vadDir, 'index.js')).resolve('onnxruntime-web/wasm'));
  const files: Record<string, string> = {
    'vad.worklet.bundle.min.js': path.join(vadDir, 'vad.worklet.bundle.min.js'),
    'silero_vad_v5.onnx': path.join(vadDir, 'silero_vad_v5.onnx'),
    'ort-wasm-simd-threaded.mjs': path.join(ortDir, 'ort-wasm-simd-threaded.mjs'),
    'ort-wasm-simd-threaded.wasm': path.join(ortDir, 'ort-wasm-simd-threaded.wasm'),
  };
  const types: Record<string, string> = {
    '.js': 'text/javascript',
    '.mjs': 'text/javascript',
    '.wasm': 'application/wasm',
    '.onnx': 'application/octet-stream',
  };
  return {
    name: 'interview-lab:vad-assets',
    configureServer(server) {
      server.middlewares.use('/vad/', (req, res, next) => {
        const name = (req.url ?? '').replace(/^\//, '').replace(/[?#].*$/, '');
        const file = files[name];
        if (!file) return next();
        res.setHeader('Content-Type', types[path.extname(name)] ?? 'application/octet-stream');
        // Este middleware roda antes dos do Vite, então o `server.headers` não chega a estes arquivos.
        for (const [k, v] of Object.entries(ISOLATION_HEADERS)) res.setHeader(k, v);
        res.end(readFileSync(file));
      });
    },
    generateBundle() {
      for (const [name, file] of Object.entries(files)) {
        this.emitFile({ type: 'asset', fileName: `vad/${name}`, source: readFileSync(file) });
      }
    },
  };
}

// /voice-assets/ em dev: a mesma rota do servidor (src/server/voiceAssets.ts), lendo de IL_VOICE_ASSETS_DIR
// ou models/voice-assets (monte com `npm run voice-assets`). Roda antes dos middlewares do Vite.
export function voiceAssetsDev(): Plugin {
  const dir = path.resolve(process.env.IL_VOICE_ASSETS_DIR ?? 'models/voice-assets');
  const assets = createVoiceAssets(dir);
  return {
    name: 'interview-lab:voice-assets-dev',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? '').replace(/[?#].*$/, '');
        if (!assets.handle(req, res, pathname)) next();
      });
    },
  };
}
