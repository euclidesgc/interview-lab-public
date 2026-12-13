// Content-Security-Policy da versão web. Vai como cabeçalho (e não como <meta>). Usado pelo servidor e
// pelo Vite em desenvolvimento.
//
// A interface só fala com o próprio servidor: o login central é conferido pelo servidor, e a ida até
// ele é uma navegação da página inteira (`location.assign` → 302), que nenhuma diretiva daqui barra
// (`form-action` só vale para formulários, e não há `navigate-to`).

/** Origem (esquema://host:porta) de uma URL, ou null. */
export function originOf(url: string | undefined | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : null;
  } catch {
    return null;
  }
}

export function buildCsp(opts: { dev?: boolean } = {}): string {
  // Em dev o Vite injeta o preâmbulo do React Refresh inline e o HMR usa WebSocket.
  const devScript = opts.dev ? " 'unsafe-inline'" : '';
  const devConnect = opts.dev ? ' ws: wss:' : '';
  return [
    "default-src 'self'",
    `script-src 'self' 'wasm-unsafe-eval'${devScript}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob: mediastream:",
    "font-src 'self' data:",
    `connect-src 'self' blob:${devConnect}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/**
 * Isolamento entre origens (`crossOriginIsolated === true`): libera o SharedArrayBuffer, de que os modelos
 * de voz no navegador precisam para usar threads no WASM. Todo arquivo que a SPA carrega (HTML, JS,
 * scripts de worker, wasm) precisa levar estes cabeçalhos: numa página isolada, um worker servido sem COEP
 * é recusado. Nada da página vem de outra origem (ver o CSP acima), então o `require-corp` não barra nada
 * hoje; se os modelos forem para outro domínio, ele terá de responder com CORS ou com
 * `Cross-Origin-Resource-Policy: cross-origin`.
 */
export const ISOLATION_HEADERS: Readonly<Record<string, string>> = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};
