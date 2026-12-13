// Build e servidor de desenvolvimento da interface web (src/web + o renderer React de sempre).
//
// Dev: Vite em http://localhost:5180 (a 5173 é do app desktop em dev), com proxy de /api e /mcp para o
// servidor Node (PORT, padrão 8787). O CSP e o isolamento (COOP/COEP) vão como cabeçalho (src/server/csp.ts).
// Build: out/web, servido pelo próprio servidor Node em produção.
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { vadAssets, voiceAssetsDev } from './vite.plugins';
import { buildCsp, ISOLATION_HEADERS } from './src/server/csp';

export default defineConfig(({ command }) => {
  const target = `http://127.0.0.1:${process.env.PORT ?? 8787}`;
  return {
    root: 'src/web',
    publicDir: false,
    plugins: [react(), vadAssets(), voiceAssetsDev()],
    build: {
      outDir: '../../out/web',
      emptyOutDir: true,
      sourcemap: false,
    },
    server: {
      port: 5180,
      strictPort: true,
      host: 'localhost',
      proxy: {
        // Regex (começa com ^): '/api' como prefixo simples pegaria também /api.ts etc.
        '^/api(/|$)': { target, changeOrigin: false },
        '^/mcp$': { target, changeOrigin: false },
        '^/robots\\.txt$': { target, changeOrigin: false },
      },
      headers:
        command === 'serve'
          ? {
              'Content-Security-Policy': buildCsp({ dev: true }),
              'X-Robots-Tag': 'noindex, nofollow',
              ...ISOLATION_HEADERS,
            }
          : {},
    },
  };
});
