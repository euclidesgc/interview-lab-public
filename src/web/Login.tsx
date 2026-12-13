// Telas da entrada da versão web que não são o app: erro ao entrar e conta sem acesso. A tela de login
// em si é a do login central da BMJ Tech (o Interview Lab não tem a sua).

import { useState } from 'react';

/** Não deu para entrar agora (rede, servidor ou login central fora do ar). */
export function BootError({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="login">
      <div className="login__card">
        <span className="wordmark">
          Interview<span>Lab</span>
        </span>
        <p className="notice notice--error" role="alert">
          {message}
        </p>
        {onRetry && (
          <button className="btn btn--primary btn--large" type="button" onClick={onRetry}>
            Tentar de novo
          </button>
        )}
      </div>
    </div>
  );
}

/** A conta entrou no login central, mas não é usuária do Interview Lab. */
export function NoAccess({ message, onSignOut }: { message: string; onSignOut(): Promise<void> }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="login">
      <div className="login__card">
        <span className="wordmark">
          Interview<span>Lab</span>
        </span>
        <h1>Sem acesso</h1>
        <p className="notice notice--error" role="alert">
          {message}
        </p>
        <p className="hint">Se você tem outra conta, saia desta e entre de novo.</p>
        <button
          className="btn btn--primary btn--large"
          type="button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void onSignOut();
          }}
        >
          {busy ? 'Saindo…' : 'Sair'}
        </button>
      </div>
    </div>
  );
}
