import { useEffect, useRef } from 'react';
import { AvatarRig, type AvatarInputs, type AvatarStatus } from './AvatarRig';
import { preloadAvatarModelWhenIdle } from './loadVrm';
import type { AvatarAudio, AvatarRole } from './rigOptions';

interface Props extends AvatarInputs {
  /** Personagem (do elenco: `Cast.interviewer` ou `Cast.coach`); sem ele, o padrão do app. */
  avatarId?: string;
  /** Papel deste avatar na chamada. Padrão: `interviewer`. */
  role?: AvatarRole;
  /** Voz que move a boca (veja `AvatarAudio`). Padrão: a do próprio papel. Lida na montagem. */
  audio?: AvatarAudio;
  /** Teto de fps (padrão do papel: 60 quem entrevista, 30 o coach). Lido na montagem. */
  maxFps?: number;
  /** Teto do DPR (padrão do papel: 2 quem entrevista, 1,5 o coach). Lido na montagem. */
  maxPixelRatio?: number;
  /** Classe do contêiner do canvas. Padrão: `interviewer-tile__scene`. */
  className?: string;
  /** Classe do canvas. Padrão: `interviewer-tile__canvas`. */
  canvasClassName?: string;
  /**
   * Laço parado. O rig é criado mesmo assim (contexto WebGL, modelo e um primeiro quadro): o custo da
   * montagem fica no começo da chamada, e mudar para false só retoma o laço.
   */
  paused?: boolean;
  /** Modelos para baixar quando o navegador estiver ocioso, depois que este avatar ficar pronto. */
  preloadAfterReady?: readonly string[];
  /** Carregando, pronto ou sem avatar 3D (o quadro mostra o avatar simples). */
  onStatus(status: AvatarStatus): void;
}

/**
 * Avatar 3D de um participante dentro do quadro dele. O canvas é criado pelo `AvatarRig` dentro
 * deste contêiner; as props vão para um ref lido a cada quadro (sem render do React por quadro).
 */
export function AvatarView({
  onStatus,
  avatarId,
  role = 'interviewer',
  audio,
  maxFps,
  maxPixelRatio,
  className = 'interviewer-tile__scene',
  canvasClassName,
  paused = false,
  preloadAfterReady,
  ...inputs
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const rigRef = useRef<AvatarRig | null>(null);
  const inputsRef = useRef<AvatarInputs>(inputs);
  const statusRef = useRef(onStatus);
  const pausedRef = useRef(paused);
  // Lidos só na montagem do rig (mudar a voz ou os tetos no meio não recria o contexto WebGL).
  const mountRef = useRef({ audio, maxFps, maxPixelRatio, canvasClassName });
  const preloadRef = useRef(preloadAfterReady);
  useEffect(() => {
    inputsRef.current = inputs;
    statusRef.current = onStatus;
    mountRef.current = { audio, maxFps, maxPixelRatio, canvasClassName };
    preloadRef.current = preloadAfterReady;
  });

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let rig: AvatarRig | null = null;
    let preloaded = false;
    const status = (s: AvatarStatus) => {
      if (s.kind === 'ready' && !preloaded) {
        preloaded = true;
        for (const id of preloadRef.current ?? []) preloadAvatarModelWhenIdle(id);
      }
      statusRef.current(s);
    };
    // Adiado um instante: a montagem dupla do StrictMode desmonta antes, sem criar contexto WebGL
    // nem montar o modelo à toa.
    const start = setTimeout(() => {
      rig = new AvatarRig(el, avatarId, () => inputsRef.current, status, {
        role,
        ...mountRef.current,
        paused: pausedRef.current,
      });
      rigRef.current = rig;
    }, 0);
    return () => {
      clearTimeout(start);
      rig?.dispose();
      if (rigRef.current === rig) rigRef.current = null;
      statusRef.current({ kind: 'loading' });
    };
  }, [avatarId, role]);

  useEffect(() => {
    pausedRef.current = paused;
    if (paused) rigRef.current?.pause();
    else rigRef.current?.resume();
  }, [paused]);

  return <div ref={containerRef} className={className} aria-hidden="true" />;
}
