import { useEffect, useState } from 'react';

/**
 * O limite de duração do vídeo por chamada (minutos), lido do servidor.
 * null enquanto não chega ou se a leitura falhar: quem usa omite a frase em vez de mostrar um número errado.
 */
/** "1 minuto", "40 minutos". */
export const minutesLabel = (n: number) => `${n} ${n === 1 ? 'minuto' : 'minutos'}`;

export function useVideoLimit(): number | null {
  const [minutes, setMinutes] = useState<number | null>(null);
  useEffect(() => {
    let alive = true;
    window.api.web.systemSettings
      .get()
      .then((s) => {
        if (alive) setMinutes(s.recordingMaxMinutes);
      })
      .catch(() => {
        if (alive) setMinutes(null);
      });
    return () => {
      alive = false;
    };
  }, []);
  return minutes;
}
