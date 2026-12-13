// "Minhas entrevistas" (só na web): as chamadas passadas do aluno, para reabrir o relatório.
// A lista vem do servidor e é só do usuário logado.

import { useEffect, useState } from 'react';
import type { SessionSummary } from '../../../shared/types';
import type { Screen } from '../App';
import { Icon } from '../components/Icon';
import { clock, formatWhen } from '../format';
import { endReasonText } from '../interview';

export function Sessions({ onNavigate, onOpen }: { onNavigate(screen: Screen): void; onOpen(sessionId: string): void }) {
  const [list, setList] = useState<SessionSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    window.api.web.sessions
      .list()
      .then((l) => alive && setList(l))
      .catch((e: Error) => alive && setError(e.message));
    return () => {
      alive = false;
    };
  }, []);

  return (
    <div className="report">
      <header className="topbar">
        <button className="btn btn--ghost" onClick={() => onNavigate('lobby')}>
          <Icon name="back" />
          Início
        </button>
        <span className="topbar__title">Minhas entrevistas</span>
      </header>
      <main className="report__body">
        <h1>Minhas entrevistas</h1>
        <p className="hint">
          Só você vê estas chamadas. Abra uma para rever a transcrição e, nas que foram gravadas, o vídeo.
        </p>
        {error && <p className="notice notice--error">{error}</p>}
        {!error && list === null && (
          <p className="report__preparing" role="status">
            <span className="dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            Carregando…
          </p>
        )}
        {list && list.length === 0 && <p className="hint">Você ainda não fez nenhuma entrevista.</p>}
        {list && list.length > 0 && (
          <ul className="sessions">
            {list.map((s) => (
              <li key={s.sessionId}>
                <button className="sessions__item" onClick={() => onOpen(s.sessionId)}>
                  <span className="sessions__when">{formatWhen(s.startedAt)}</span>
                  <span className="sessions__title">{s.roteiroTitle}</span>
                  <span className="sessions__meta">
                    {s.durationMs !== null && <span>{clock(s.durationMs)}</span>}
                    <span>
                      {s.studentTurns} {s.studentTurns === 1 ? 'resposta' : 'respostas'}
                    </span>
                    {s.endReason && <span>{endReasonText[s.endReason]}</span>}
                    {/* A gravação em vídeo vem desligada: só as chamadas gravadas ganham a marca. */}
                    {s.hasVideo && <span className="sessions__badge sessions__badge--video">Com vídeo</span>}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
        <button className="btn btn--primary" onClick={() => onNavigate('lobby')}>
          Voltar para o início
        </button>
      </main>
    </div>
  );
}
