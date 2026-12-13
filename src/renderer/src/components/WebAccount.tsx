import { Icon } from './Icon';

/** Usuário logado e o botão Sair. */
export function WebAccount() {
  const user = window.api.web.user;
  if (!user) return null;
  return (
    <span className="web-account">
      <Icon name="user" size={18} />
      <span className="web-account__name" title={user.email}>
        {user.name || user.email}
      </span>
      <button className="btn btn--ghost" onClick={() => void window.api.web.logout()}>
        Sair
      </button>
    </span>
  );
}
