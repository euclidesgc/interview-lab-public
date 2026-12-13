// Arquivos que o navegador baixa para falar (e, depois, transcrever) sem passar pelo servidor de voz:
// modelo do Kokoro, vozes, runtime do onnxruntime-web e o Whisper em WebAssembly. Saem do próprio
// domínio, em /voice-assets/…, para a CSP continuar a mesma (connect-src 'self') e não haver CORS.
//
// Layout da pasta (IL_VOICE_ASSETS_DIR); todo caminho carrega a versão do que contém, por isso o cache
// é imutável (mudou o conteúdo, mudou o caminho):
//   kokoro/<revisão-hf>/{config.json,tokenizer.json,tokenizer_config.json,onnx/model.onnx}
//   kokoro-voices/<versão-do-kokoro-js>/<voz>.bin
//   ort/<versão-do-onnxruntime-web>/ort-wasm-simd-threaded.jsep.{mjs,wasm}
//   whisper/wasm/<versão>/{mt,st}/whisper-wasm.{mjs,wasm}   (wasm/whisper/version.json)
//   whisper/models/<revisão-hf>/ggml-<modelo>.bin
// Só leitura (GET/HEAD), com Content-Length e Range simples (um intervalo), para o navegador poder
// retomar um download de centenas de MB.

import { createReadStream, existsSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { ISOLATION_HEADERS } from './csp';
import { sendError } from './http';

export const VOICE_ASSETS_PREFIX = '/voice-assets/';

const TYPES: Record<string, string> = {
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.onnx': 'application/octet-stream',
  '.bin': 'application/octet-stream',
};

const IMMUTABLE = 'public, max-age=31536000, immutable';

function fail(res: ServerResponse, status: number, message: string, extra: Record<string, string> = {}) {
  sendError(res, status, message, { ...ISOLATION_HEADERS, ...extra });
}

/** `bytes=a-b`, `bytes=a-` ou `bytes=-n` (um intervalo só). null = sem Range válido de um intervalo. */
function parseRange(header: string, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start: number;
  let end: number;
  if (m[1] === '') {
    const n = Number(m[2]);
    if (n === 0) return 'unsatisfiable';
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return 'unsatisfiable';
  return { start, end };
}

export function createVoiceAssets(dir: string | null | undefined) {
  const root = dir ? path.resolve(dir) : null;

  return {
    /** true se o pedido era deste prefixo (e já foi respondido, com 404 se não houver o arquivo). */
    handle(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
      if (!pathname.startsWith(VOICE_ASSETS_PREFIX)) return false;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        fail(res, 405, 'Método não permitido.', { Allow: 'GET, HEAD' });
        return true;
      }
      let rel: string;
      try {
        rel = decodeURIComponent(pathname.slice(VOICE_ASSETS_PREFIX.length));
      } catch {
        fail(res, 400, 'Endereço inválido.');
        return true;
      }
      if (rel.includes('\0') || rel.includes('\\')) {
        fail(res, 400, 'Endereço inválido.');
        return true;
      }
      // Sem segmentos "." / ".." e sem arquivos ocultos: nada de normalizar para dentro da pasta.
      const parts = rel.split('/');
      if (!rel || parts.some((p) => p === '' || p === '.' || p === '..' || p.startsWith('.'))) {
        fail(res, 404, 'Não encontrado.');
        return true;
      }
      const file = root ? path.resolve(root, ...parts) : null;
      if (!root || !file || !file.startsWith(root + path.sep) || !existsSync(file) || !statSync(file).isFile()) {
        fail(res, 404, 'Não encontrado.');
        return true;
      }
      const size = statSync(file).size;
      const headers: Record<string, string | number> = {
        'Content-Type': TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
        'Cache-Control': IMMUTABLE,
        'Accept-Ranges': 'bytes',
        ...ISOLATION_HEADERS,
      };
      let status = 200;
      let range: { start: number; end: number } | null = null;
      const rangeHeader = req.headers.range;
      if (typeof rangeHeader === 'string') {
        const r = parseRange(rangeHeader, size);
        if (r === 'unsatisfiable') {
          fail(res, 416, 'Intervalo inválido.', { 'Content-Range': `bytes */${size}` });
          return true;
        }
        range = r; // null (formato que não tratamos, ex.: vários intervalos): responde o arquivo inteiro
      }
      if (range) {
        status = 206;
        headers['Content-Range'] = `bytes ${range.start}-${range.end}/${size}`;
        headers['Content-Length'] = range.end - range.start + 1;
      } else {
        headers['Content-Length'] = size;
      }
      res.writeHead(status, headers);
      if (req.method === 'HEAD') {
        res.end();
        return true;
      }
      const stream = createReadStream(file, range ? { start: range.start, end: range.end } : undefined);
      stream.on('error', () => res.destroy());
      res.on('close', () => stream.destroy());
      stream.pipe(res);
      return true;
    },
  };
}
