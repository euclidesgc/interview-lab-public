// Gera os retratos fixos dos avatares (src/renderer/src/avatar-portraits/<id>.png) a partir dos VRM
// em assets/avatar. Roda uma vez (e de novo só se o modelo ou o enquadramento do rig mudar):
//
//   npm run avatar-portraits
//
// Sobe um Vite só com a página de captura (scripts/avatar-portraits/), que serve os .vrm direto da
// pasta (sem login do app), abre num Chrome sem janela (src/server/dev/cdp.mjs) e grava os PNG.
// O WebGL vem do SwiftShader (CPU): mesma imagem em qualquer Mac, sem depender da GPU.

import { createReadStream, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { launchChrome } from '../src/server/dev/cdp.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const avatarDir = path.join(root, 'assets/avatar');
const outDir = path.join(root, 'src/renderer/src/avatar-portraits');
const SIZE = { width: 960, height: 540 };
const IDS = ['ember', 'nova'];
/** Bits por canal na cor do personagem (ver `posterize` em capture.ts); 8 = sem perda. */
const BITS = Number(process.env.PORTRAIT_BITS ?? 5);

/** Serve /avatar/<arquivo>.vrm direto de assets/avatar. */
const serveAvatars = () => ({
  name: 'il-avatar-files',
  configureServer(server) {
    server.middlewares.use('/avatar', (req, res, next) => {
      const name = decodeURIComponent((req.url ?? '').split('?')[0]).replace(/^\//, '');
      const file = path.join(avatarDir, name);
      if (!/^[\w-]+\.vrm$/.test(name) || !existsSync(file)) return next();
      res.setHeader('Content-Type', 'model/gltf-binary');
      res.setHeader('Content-Length', statSync(file).size);
      createReadStream(file).pipe(res);
    });
  },
});

const server = await createServer({
  configFile: false,
  root: path.join(root, 'scripts/avatar-portraits'),
  cacheDir: path.join(root, 'node_modules/.vite-avatar-portraits'),
  logLevel: 'warn',
  plugins: [serveAvatars()],
  // Otimiza as dependências antes de abrir a página: uma otimização no meio recarregaria a aba.
  optimizeDeps: {
    entries: ['index.html'],
    include: ['three', 'three/examples/jsm/loaders/GLTFLoader.js', '@pixiv/three-vrm'],
  },
  server: { host: '127.0.0.1', port: 0, fs: { allow: [root] } },
});

let browser;
try {
  await server.listen();
  const { port } = server.httpServer.address();
  const url = `http://127.0.0.1:${port}/`;
  browser = await launchChrome({
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=1280,800'],
  });
  const page = await browser.newPage(url);
  await page.waitFor('window.__portraits?.ready === true', 60000);
  mkdirSync(outDir, { recursive: true });
  for (const id of IDS) {
    const r = await page.evaluate(`window.__portraits.capture(${JSON.stringify(id)}, ${SIZE.width}, ${SIZE.height}, ${BITS})`, 120000);
    const png = Buffer.from(r.dataUrl.replace(/^data:image\/png;base64,/, ''), 'base64');
    const file = path.join(outDir, `${id}.png`);
    writeFileSync(file, png);
    console.log(
      `${path.relative(root, file)}: ${SIZE.width}x${SIZE.height}, ${(png.length / 1024).toFixed(0)} KB ` +
        `(cabeça ${r.head.join(', ')}; altura da cabeça ${r.headHeight}; câmera ${r.camera.join(', ')}; ${r.gpu})`,
    );
  }
} finally {
  await browser?.close();
  await server.close();
}
