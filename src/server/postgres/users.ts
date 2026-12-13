// Lista de usuários no Postgres (tabela `users`): quem o login central autenticou só entra se o
// e-mail estiver aqui. Os e-mails são guardados em minúsculas (ver `normalizeEmail`). `is_admin` marca o
// admin do sistema: o usuário de SEED_ADMIN_EMAIL (promovido em toda subida) e quem mais for marcado
// direto no banco; não há tela de gestão de usuários.

import type { WebUser } from '../../shared/types';
import { USER_ID_RE } from '../auth';
import { normalizeEmail, type UserDirectory } from '../users';
import type { Db } from './db';

interface UserRow {
  id: string;
  email: string;
  name: string;
  is_admin: boolean;
}

const toUser = (r: UserRow): WebUser => ({ userId: r.id, email: r.email, name: r.name, admin: r.is_admin === true });

export class PostgresUsers implements UserDirectory {
  constructor(private readonly db: Db) {}

  async findByEmail(email: string): Promise<WebUser | null> {
    const wanted = typeof email === 'string' ? normalizeEmail(email) : '';
    if (!wanted) return null;
    const { rows } = await this.db.query<UserRow>('procurar o usuário pelo e-mail', 'SELECT id, email, name, is_admin FROM users WHERE email = $1', [wanted]);
    return rows[0] && USER_ID_RE.test(rows[0].id) ? toUser(rows[0]) : null;
  }

  async findById(userId: string): Promise<WebUser | null> {
    if (typeof userId !== 'string' || !USER_ID_RE.test(userId)) return null;
    const { rows } = await this.db.query<UserRow>('procurar o usuário', 'SELECT id, email, name, is_admin FROM users WHERE id = $1', [userId]);
    return rows[0] ? toUser(rows[0]) : null;
  }
}
