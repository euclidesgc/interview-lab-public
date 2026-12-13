// Quem pode usar o Interview Lab.
//
// A conta e a senha são do login central da BMJ Tech (shared-login). Ter conta lá não dá acesso
// sozinho: o servidor acha o aluno pelo e-mail na sua própria lista de usuários. Quem não está nela
// recebe 403.
//
// A interface `UserDirectory` tem duas versões: `MemoryUsers` (aqui; dados em disco e testes) e a do
// Postgres (tabela `users`; produção). O `userId` é sempre o deste sistema, nunca o do login central.

import { createHash } from 'node:crypto';
import type { WebUser } from '../shared/types';

export interface UserDirectory {
  /** Usuário com este e-mail (sem diferenciar maiúsculas), ou null se não está cadastrado. */
  findByEmail(email: string): Promise<WebUser | null>;
  /** Usuário com este id, ou null se não existe mais. */
  findById(userId: string): Promise<WebUser | null>;
}

/** Forma única de comparar e guardar e-mails. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Id estável de um usuário da lista em memória (cabe na regex de ids e vira nome de pasta). */
export function memoryUserId(email: string): string {
  return `u-${createHash('sha256').update(normalizeEmail(email)).digest('hex').slice(0, 24)}`;
}

/** Lista fixa de usuários, montada na subida. */
export class MemoryUsers implements UserDirectory {
  private readonly byEmail = new Map<string, WebUser>();
  private readonly byId = new Map<string, WebUser>();

  /** `admin`: admin do sistema (o usuário de SEED_ADMIN_EMAIL); os outros não são. */
  constructor(users: { email: string; name?: string; admin?: boolean }[]) {
    for (const u of users) {
      const email = normalizeEmail(u.email);
      if (!email || this.byEmail.has(email)) continue;
      const user: WebUser = { userId: memoryUserId(email), email, name: u.name?.trim() || email, admin: u.admin === true };
      this.byEmail.set(email, user);
      this.byId.set(user.userId, user);
    }
  }

  async findByEmail(email: string): Promise<WebUser | null> {
    return this.byEmail.get(normalizeEmail(email)) ?? null;
  }

  async findById(userId: string): Promise<WebUser | null> {
    return this.byId.get(userId) ?? null;
  }
}
