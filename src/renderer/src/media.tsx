// Câmera, microfone e alto-falante: um único stream compartilhado entre a tela
// inicial e a chamada, para a câmera não reiniciar ao entrar na entrevista.

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { setVoiceInput } from './voice';
import { setRecordingMedia } from './recorder';

export interface Devices {
  audioinput: MediaDeviceInfo[];
  audiooutput: MediaDeviceInfo[];
  videoinput: MediaDeviceInfo[];
}

interface MediaState {
  stream: MediaStream | null;
  error: string | null;
  devices: Devices;
  micId: string;
  camId: string;
  speakerId: string;
  micOn: boolean;
  camOn: boolean;
  hasVideo: boolean;
  setMicId(id: string): void;
  setCamId(id: string): void;
  setSpeakerId(id: string): void;
  toggleMic(): void;
  toggleCam(): void;
}

const MediaContext = createContext<MediaState | null>(null);

const emptyDevices: Devices = { audioinput: [], audiooutput: [], videoinput: [] };

function describeError(e: unknown): string {
  const name = e instanceof DOMException ? e.name : '';
  if (name === 'NotAllowedError')
    return 'O navegador não deu permissão para usar câmera e microfone. Libere nas permissões do site (ícone ao lado do endereço). Sem microfone, você responde digitando.';
  if (name === 'NotFoundError') return 'Nenhum microfone encontrado. Sem microfone, você responde digitando.';
  if (name === 'NotReadableError') return 'A câmera ou o microfone está em uso por outro app. Feche o outro app e tente de novo.';
  return 'Não foi possível acessar câmera e microfone.';
}

const stored = (k: string) => localStorage.getItem(`il.${k}`) ?? '';

export function MediaProvider({ children }: { children: ReactNode }) {
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [devices, setDevices] = useState<Devices>(emptyDevices);
  const [micId, setMicIdState] = useState(() => stored('micId'));
  const [camId, setCamIdState] = useState(() => stored('camId'));
  const [speakerId, setSpeakerIdState] = useState(() => stored('speakerId'));
  const [micOn, setMicOn] = useState(true);
  const [camOn, setCamOn] = useState(true);
  const streamRef = useRef<MediaStream | null>(null);

  const refreshDevices = useCallback(async () => {
    const list = await navigator.mediaDevices.enumerateDevices();
    setDevices({
      audioinput: list.filter((d) => d.kind === 'audioinput'),
      audiooutput: list.filter((d) => d.kind === 'audiooutput'),
      videoinput: list.filter((d) => d.kind === 'videoinput'),
    });
  }, []);

  // (Re)abre o stream quando o microfone ou a câmera escolhidos mudam.
  useEffect(() => {
    let cancelled = false;
    const audio: MediaTrackConstraints = {
      deviceId: micId ? { exact: micId } : undefined,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    };
    const video: MediaTrackConstraints = {
      deviceId: camId ? { exact: camId } : undefined,
      width: { ideal: 1280 },
      height: { ideal: 720 },
    };

    (async () => {
      let next: MediaStream | null = null;
      try {
        next = await navigator.mediaDevices.getUserMedia({ audio, video });
        setError(null);
      } catch (e) {
        // Sem câmera ainda dá para treinar: tenta só o microfone.
        try {
          next = await navigator.mediaDevices.getUserMedia({ audio });
          setError(null);
        } catch {
          setError(describeError(e));
        }
      }
      if (cancelled) {
        next?.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = next;
      setStream(next);
      await refreshDevices();
    })();

    return () => {
      cancelled = true;
    };
  }, [micId, camId, refreshDevices]);

  useEffect(() => {
    navigator.mediaDevices.addEventListener('devicechange', refreshDevices);
    return () => {
      navigator.mediaDevices.removeEventListener('devicechange', refreshDevices);
      streamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, [refreshDevices]);

  // Ligar/desligar mantém o stream e só habilita ou desabilita a trilha.
  useEffect(() => {
    stream?.getAudioTracks().forEach((t) => (t.enabled = micOn));
  }, [stream, micOn]);
  useEffect(() => {
    stream?.getVideoTracks().forEach((t) => (t.enabled = camOn));
  }, [stream, camOn]);
  // A escuta da voz (voice.tsx) usa a mesma trilha do microfone e pausa com ele.
  useEffect(() => setVoiceInput(stream, micOn), [stream, micOn]);
  // A gravação (recorder.ts) desenha a sua imagem a partir da mesma trilha da câmera.
  useEffect(() => setRecordingMedia(stream, camOn), [stream, camOn]);

  const persist = (k: string, setter: (v: string) => void) => (id: string) => {
    localStorage.setItem(`il.${k}`, id);
    setter(id);
  };

  const value: MediaState = {
    stream,
    error,
    devices,
    micId,
    camId,
    speakerId,
    micOn,
    camOn,
    hasVideo: (stream?.getVideoTracks().length ?? 0) > 0,
    setMicId: persist('micId', setMicIdState),
    setCamId: persist('camId', setCamIdState),
    setSpeakerId: persist('speakerId', setSpeakerIdState),
    toggleMic: () => setMicOn((v) => !v),
    toggleCam: () => setCamOn((v) => !v),
  };

  return <MediaContext.Provider value={value}>{children}</MediaContext.Provider>;
}

export function useMedia(): MediaState {
  const ctx = useContext(MediaContext);
  if (!ctx) throw new Error('useMedia precisa estar dentro de <MediaProvider>');
  return ctx;
}
