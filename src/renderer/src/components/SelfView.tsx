import { useEffect, useRef } from 'react';
import { useMedia } from '../media';
import { MicMeter } from './MicMeter';

// Sua imagem (espelhada, como num espelho), com indicador de volume do microfone.
export function SelfView({ compact = false }: { compact?: boolean }) {
  const { stream, camOn, micOn, hasVideo } = useMedia();
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    if (videoRef.current) videoRef.current.srcObject = stream;
  }, [stream]);

  const showVideo = hasVideo && camOn;

  return (
    <div className={`self-view${compact ? ' self-view--compact' : ''}`}>
      <video ref={videoRef} autoPlay muted playsInline className={showVideo ? '' : 'is-hidden'} />
      {!showVideo && (
        <div className="self-view__placeholder">
          <span className="self-view__avatar">Você</span>
          {!compact && <span>{hasVideo ? 'Câmera desligada' : 'Sem câmera'}</span>}
        </div>
      )}
      <div className="self-view__tag">
        <span>Você</span>
        <MicMeter stream={stream} active={micOn} />
      </div>
    </div>
  );
}
