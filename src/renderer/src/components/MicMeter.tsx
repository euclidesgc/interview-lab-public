import { useEffect, useRef } from 'react';
import { Icon } from './Icon';

// Três barras que acompanham o volume do microfone em tempo real.
// Atualiza uma variável CSS direto no elemento para não re-renderizar o React a cada frame.
export function MicMeter({ stream, active }: { stream: MediaStream | null; active: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const track = stream?.getAudioTracks()[0];
    if (!track || !active) {
      ref.current?.style.setProperty('--level', '0');
      return;
    }
    const ctx = new AudioContext();
    const source = ctx.createMediaStreamSource(new MediaStream([track]));
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    const data = new Float32Array(analyser.fftSize);
    let raf = 0;
    let smooth = 0;

    const tick = () => {
      analyser.getFloatTimeDomainData(data);
      let sum = 0;
      for (const v of data) sum += v * v;
      const rms = Math.sqrt(sum / data.length);
      const level = Math.min(1, rms * 9);
      smooth = level > smooth ? level : smooth * 0.85 + level * 0.15;
      ref.current?.style.setProperty('--level', smooth.toFixed(3));
      raf = requestAnimationFrame(tick);
    };
    tick();

    return () => {
      cancelAnimationFrame(raf);
      source.disconnect();
      ctx.close();
    };
  }, [stream, active]);

  if (!active) {
    return (
      <span className="mic-meter mic-meter--off" title="Microfone desligado">
        <Icon name="micOff" size={14} />
      </span>
    );
  }

  return (
    <span ref={ref} className="mic-meter" role="img" aria-label="Volume do microfone">
      <i />
      <i />
      <i />
    </span>
  );
}
