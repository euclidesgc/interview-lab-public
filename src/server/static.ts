// Arquivos da SPA construída (out/web), com fallback para o index.html nas rotas da interface.
// Nunca serve nada fora da pasta; /api, /mcp e /.well-known não chegam aqui.

import { createReadStream, existsSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { ISOLATION_HEADERS } from './csp';
import { sendError } from './http';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.onnx': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
};

export function createStatic(webDir: string, csp: string) {
  const root = path.resolve(webDir);
  const enabled = existsSync(path.join(root, 'index.html'));

  function sendFile(req: IncomingMessage, res: ServerResponse, file: string, isIndex: boolean) {
    const st = statSync(file);
    const ext = path.extname(file).toLowerCase();
    const headers: Record<string, string | number> = {
      'Content-Type': TYPES[ext] ?? 'application/octet-stream',
      'Content-Length': st.size,
      ...ISOLATION_HEADERS,
    };
    if (ext === '.html') {
      headers['Content-Security-Policy'] = csp;
      headers['Cache-Control'] = 'no-cache';
    } else if (!isIndex && file.startsWith(path.join(root, 'assets') + path.sep)) {
      headers['Cache-Control'] = 'public, max-age=31536000, immutable'; // nomes com hash do Vite
    } else {
      headers['Cache-Control'] = 'public, max-age=3600';
    }
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    createReadStream(file).pipe(res);
  }

  return {
    enabled,
    handle(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
      if (!enabled || (req.method !== 'GET' && req.method !== 'HEAD')) return false;
      let rel: string;
      try {
        rel = decodeURIComponent(pathname);
      } catch {
        sendError(res, 400, 'Endereço inválido.');
        return true;
      }
      if (rel.includes('\0')) {
        sendError(res, 400, 'Endereço inválido.');
        return true;
      }
      const file = path.resolve(root, `.${path.posix.normalize(`/${rel}`)}`);
      if (file.startsWith(root + path.sep) && existsSync(file) && statSync(file).isFile()) {
        sendFile(req, res, file, false);
        return true;
      }
      // Rotas da interface (sem extensão, pedindo HTML): devolve o index.html.
      const accept = String(req.headers.accept ?? '');
      if (!path.extname(rel) && (accept.includes('text/html') || accept === '' || accept.includes('*/*'))) {
        sendFile(req, res, path.join(root, 'index.html'), true);
        return true;
      }
      return false;
    },
  };
}
