// Linha discreta no lobby enquanto o Whisper do navegador baixa (só na primeira vez) ou é testado. Some
// quando fica pronto; se falhar, a transcrição continua no servidor sem aviso.

import { useSyncExternalStore } from 'react';
import { browserSttView, onBrowserStt } from './browserStt';

export function BrowserSttProgress() {
  const v = useSyncExternalStore(onBrowserStt, browserSttView);
  if (v.state !== 'loading' && v.state !== 'probing') return null;
  const downloading = v.total > 0 && v.loaded > 0;
  const pct = downloading ? Math.min(100, Math.round((v.loaded / v.total) * 100)) : null;
  const text =
    v.state === 'probing' || !downloading
      ? 'Preparando a transcrição neste navegador…'
      : `Baixando a transcrição para este navegador: ${pct}% (só na primeira vez)`;
  return (
    <p className="hint voice-hint voice-hint--browser" aria-live="off">
      <small>{text}</small>
    </p>
  );
}
