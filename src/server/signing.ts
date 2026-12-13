// URLs assinadas para as gravações.
//
// O <video> e os links de download do navegador não mandam o cabeçalho Authorization, então as três
// rotas de mídia (vídeo, legendas e transcrição de uma sessão) aceitam, no lugar do login, uma
// assinatura HMAC-SHA256 curta, presa ao usuário, à sessão e a um prazo (~2 h). Ela não vale em
// nenhuma outra rota. A chave vem de IL_SECRET (obrigatória em produção; em dev, aleatória a cada subida se faltar).

import { createHmac, timingSafeEqual } from 'node:crypto';

export const SIGNED_URL_TTL_MS = 2 * 60 * 60 * 1000;

export interface MediaSignature {
  u: string;
  e: string;
  s: string;
}

export class UrlSigner {
  constructor(
    private readonly secret: Buffer,
    private readonly ttlMs = SIGNED_URL_TTL_MS,
  ) {}

  private mac(userId: string, sessionId: string, exp: number): string {
    return createHmac('sha256', this.secret).update(`il-media-v1|${userId}|${sessionId}|${exp}`).digest('base64url');
  }

  /** Query string (`u`, `e`, `s`) que autoriza a mídia de `sessionId` para `userId` até o prazo. */
  sign(userId: string, sessionId: string, now = Date.now()): { query: string; expiresAt: number } {
    const exp = Math.floor((now + this.ttlMs) / 1000);
    const q = new URLSearchParams({ u: userId, e: String(exp), s: this.mac(userId, sessionId, exp) });
    return { query: q.toString(), expiresAt: exp * 1000 };
  }

  /**
   * Confere a assinatura da URL para `sessionId`. Devolve o userId se ela vale; null se não há
   * assinatura; lança 'expired' ou 'invalid'.
   */
  verify(params: URLSearchParams, sessionId: string, now = Date.now()): string | null {
    const u = params.get('u');
    const e = params.get('e');
    const s = params.get('s');
    if (u === null && e === null && s === null) return null;
    if (!u || !e || !s || !/^\d{1,12}$/.test(e) || !/^[A-Za-z0-9_-]{43}$/.test(s)) throw new Error('invalid');
    const exp = Number(e);
    const want = Buffer.from(this.mac(u, sessionId, exp));
    const got = Buffer.from(s);
    if (want.length !== got.length || !timingSafeEqual(want, got)) throw new Error('invalid');
    if (exp * 1000 < now) throw new Error('expired');
    return u;
  }
}
