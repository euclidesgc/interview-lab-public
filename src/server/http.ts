// Utilitários HTTP (só node:http): respostas JSON, leitura do corpo com limite e erros pt-BR.

import type { IncomingMessage, ServerResponse } from 'node:http';

/** Erro com status HTTP e mensagem pronta para o aluno (pt-BR). */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Código estável para a interface reagir (ex.: `sem_acesso`), além da mensagem. */
    readonly code?: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

/** Cabeçalhos de toda resposta: nada deste site deve ser indexado. */
export function baseHeaders(res: ServerResponse) {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  if (res.writableEnded || res.destroyed) return false;
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(data),
    ...headers,
  });
  res.end(data);
  return true;
}

export function sendError(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}, code?: string) {
  return sendJson(res, status, code ? { error: message, code } : { error: message }, headers);
}

/** Endereço do cliente. Atrás de um proxy confiável (IL_TRUST_PROXY), o primeiro do X-Forwarded-For. */
export function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    const first = (Array.isArray(xff) ? xff[0] : xff)?.split(',')[0]?.trim();
    if (first && first.length <= 64) return first;
  }
  return req.socket.remoteAddress ?? 'desconhecido';
}

/** Lê o corpo inteiro, recusando (413) o que passar de `limit` bytes. */
export function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] ?? 0);
    if (declared > limit) {
      reject(new HttpError(413, 'A requisição é grande demais.'));
      req.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    req.on('data', (c: Buffer) => {
      if (failed) return;
      size += c.length;
      if (size > limit) {
        failed = true;
        reject(new HttpError(413, 'A requisição é grande demais.'));
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks));
    });
    req.on('error', (e) => {
      if (!failed) reject(e);
    });
  });
}

export async function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
  const buf = await readBody(req, limit);
  if (!buf.length) return null;
  try {
    return JSON.parse(buf.toString('utf8')) as unknown;
  } catch {
    throw new HttpError(400, 'O corpo da requisição não é um JSON válido.');
  }
}

/** Cabeçalho `Cookie` do pedido (ou null se não veio nenhum). */
export function cookieHeader(req: IncomingMessage): string | null {
  const h = req.headers.cookie;
  return typeof h === 'string' && h.trim() ? h : null;
}

/** Redirecionamento (302) sem corpo. */
export function sendRedirect(res: ServerResponse, location: string) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', 'Content-Length': 0 });
  res.end();
}

/**
 * Caminho interno do site para onde voltar depois do login: começa com `/` e não é `//host` nem
 * `/\host` (que o navegador lê como outro site). Qualquer outra coisa vira `/`.
 */
export function safeRedirectPath(raw: string | null | undefined): string {
  if (!raw || raw.length > 2000 || !raw.startsWith('/') || raw.startsWith('//')) return '/';
  // Barra invertida e caracteres de controle: o navegador normaliza e o destino pode mudar de site.
  if (/[\\\u0000-\u001f\u007f]/.test(raw)) return '/';
  return raw;
}

/** Token do cabeçalho `Authorization: Bearer <token>` (ou null). */
export function bearer(req: IncomingMessage): string | null {
  const h = req.headers.authorization;
  if (typeof h !== 'string') return null;
  const m = /^Bearer\s+(\S{1,4096})\s*$/i.exec(h);
  return m ? m[1] : null;
}
