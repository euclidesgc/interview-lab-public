// Entrada da versão web: instala o `window.api` (fetch + stream de eventos), descobre quem está
// entrando (`GET /api/me`; sem sessão, vai ao login central) e só então carrega o renderer React de
// sempre — os módulos dele usam o `window.api` ao carregar.

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/schibsted-grotesk/400.css';
import '@fontsource/schibsted-grotesk/500.css';
import '@fontsource/schibsted-grotesk/700.css';
import '@fontsource/schibsted-grotesk/800.css';
import '../renderer/src/styles.css';
import { createWebApi } from './webApi';
import { WebAuth, type PublicConfig } from './auth';
import { BootError, NoAccess } from './Login';

async function boot() {
  const el = document.getElementById('root')!;
  const reload = () => window.location.reload();
  let config: PublicConfig;
  try {
    const r = await fetch('/api/config');
    if (!r.ok) throw new Error(String(r.status));
    config = (await r.json()) as PublicConfig;
  } catch {
    createRoot(el).render(<BootError message="Não foi possível falar com o servidor do Interview Lab." onRetry={reload} />);
    return;
  }

  const auth = new WebAuth(config);
  const { api, startEvents } = createWebApi(auth);
  window.api = api;

  const who = await auth.load();
  if (who.kind === 'login') {
    // Sem sessão: a página inteira vai ao login central e volta para esta mesma tela.
    if (auth.toLogin()) return;
    createRoot(el).render(
      <BootError
        message="O login da BMJ Tech aceitou a sua conta, mas o Interview Lab não reconheceu a sessão. Confira se os cookies não estão bloqueados e tente de novo."
        onRetry={() => auth.retry()}
      />,
    );
    return;
  }
  if (who.kind === 'no_access') {
    createRoot(el).render(<NoAccess message={who.message} onSignOut={() => auth.logout()} />);
    return;
  }
  if (who.kind === 'error') {
    createRoot(el).render(<BootError message={who.message} onRetry={auth.mode === 'dev' ? reload : () => auth.retry()} />);
    return;
  }

  // O stream abre antes do renderer: a entrevista não pode perder os primeiros eventos.
  startEvents();
  const { App } = await import('../renderer/src/App');
  createRoot(el).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void boot();
