import { useEffect, useState } from 'react';
import type { Screen } from '../App';
import { Icon } from '../components/Icon';
import { ProfileSection } from '../components/ProfileSection';
import { cleanError } from '../interview';
import {
  refreshRecordVideoSetting,
  saveRecordVideoSetting,
  saveUserSettings,
  useEnglishLevelSetting,
  useRecordVideoSetting,
} from '../recorder';
import { ConnectorSection } from '../components/ConnectorSection';
import { WebAccount } from '../components/WebAccount';
import { RECORDING_MAX_MINUTES, validRecordingMaxMinutes } from '../../../shared/systemSettings';
import { minutesLabel, useVideoLimit } from './useVideoLimit';
import { CEFR_LEVELS, isCefrLevel, type CefrLevel } from '../../../shared/levelProfiles';
import { LevelProfilesAdmin } from './LevelProfilesAdmin';

export type SettingsSection = 'connector' | 'voice' | 'session' | 'profile' | 'admin';

const sections: { id: SettingsSection; label: string }[] = [
  { id: 'connector', label: 'Conector de IA' },
  { id: 'voice', label: 'Voz' },
  { id: 'session', label: 'Sessão' },
  { id: 'profile', label: 'Seu perfil' },
  { id: 'admin', label: 'Administração' },
];

const levelNames: Record<CefrLevel, string> = {
  A1: 'Iniciante',
  A2: 'Básico',
  B1: 'Intermediário',
  B2: 'Intermediário superior',
  C1: 'Avançado',
  C2: 'Proficiente',
};

interface Props {
  initialSection?: SettingsSection;
  onNavigate(screen: Screen): void;
}

export function Settings({ initialSection = 'connector', onNavigate }: Props) {
  const [section, setSection] = useState<SettingsSection>(initialSection);
  // Nível de inglês: guardado no servidor junto com a opção de gravar (null enquanto não chega).
  const englishLevel = useEnglishLevelSetting();
  const [savingLevel, setSavingLevel] = useState(false);
  const [levelError, setLevelError] = useState<string | null>(null);
  // Guardada no servidor, por aluno (null enquanto não chega: o interruptor fica travado).
  const record = useRecordVideoSetting();
  const [savingRecord, setSavingRecord] = useState(false);
  const [recordError, setRecordError] = useState<string | null>(null);

  const videoLimit = useVideoLimit();

  // Administração: só o admin vê. O servidor também recusa quem não é admin.
  const isAdmin = window.api.web.user?.admin === true;
  const [limitText, setLimitText] = useState('');
  const [limitSaved, setLimitSaved] = useState<number | null>(null);
  const [savingLimit, setSavingLimit] = useState(false);
  const [limitError, setLimitError] = useState<string | null>(null);
  const [limitDone, setLimitDone] = useState(false);

  useEffect(() => {
    void refreshRecordVideoSetting();
  }, []);

  useEffect(() => {
    if (!isAdmin) return;
    let alive = true;
    window.api.web.systemSettings
      .get()
      .then((s) => {
        if (!alive) return;
        setLimitSaved(s.recordingMaxMinutes);
        setLimitText(String(s.recordingMaxMinutes));
      })
      .catch((e) => {
        if (alive) setLimitError(`Não foi possível ler o limite atual: ${cleanError(e)}`);
      });
    return () => {
      alive = false;
    };
  }, [isAdmin]);

  // O que o texto da opção de gravar mostra: para o admin, o valor que ele acabou de salvar.
  const shownLimit = limitSaved ?? videoLimit;

  const limitValue = limitText.trim() === '' ? NaN : Number(limitText);
  const limitValid = validRecordingMaxMinutes(limitValue);

  const saveLimit = async () => {
    if (!limitValid) return;
    setSavingLimit(true);
    setLimitError(null);
    setLimitDone(false);
    try {
      const saved = await window.api.web.systemSettings.save({ recordingMaxMinutes: limitValue });
      setLimitSaved(saved.recordingMaxMinutes);
      setLimitText(String(saved.recordingMaxMinutes));
      setLimitDone(true);
    } catch (e) {
      setLimitError(`Não foi possível salvar: ${cleanError(e)}`);
    } finally {
      setSavingLimit(false);
    }
  };

  const chooseLevel = async (value: string) => {
    if (!isCefrLevel(value)) return;
    setSavingLevel(true);
    setLevelError(null);
    try {
      await saveUserSettings({ englishLevel: value });
    } catch (e) {
      // O seletor já voltou ao que estava guardado.
      setLevelError(`Não foi possível salvar: ${cleanError(e)}`);
    } finally {
      setSavingLevel(false);
    }
  };

  const chooseRecord = async (on: boolean) => {
    setSavingRecord(true);
    setRecordError(null);
    try {
      await saveRecordVideoSetting(on);
    } catch (e) {
      // O interruptor já voltou ao que estava guardado.
      setRecordError(`Não foi possível salvar: ${cleanError(e)}`);
    } finally {
      setSavingRecord(false);
    }
  };

  return (
    <div className="settings">
      <header className="topbar">
        <button className="btn btn--ghost" onClick={() => onNavigate('lobby')}>
          <Icon name="back" />
          Voltar
        </button>
        <span className="topbar__title">Configurações</span>
        <div className="topbar__actions">
          <WebAccount />
        </div>
      </header>

      <div className="settings__body">
        <nav className="settings__nav" aria-label="Seções das configurações">
          {sections
            .filter((s) => s.id !== 'admin' || isAdmin)
            .map((s) => (
            <button
              key={s.id}
              className={section === s.id ? 'is-active' : ''}
              aria-current={section === s.id ? 'page' : undefined}
              onClick={() => setSection(s.id)}
            >
              {s.label}
            </button>
          ))}
        </nav>

        <main className="settings__content">
          {section === 'connector' && <ConnectorSection />}

          {section === 'voice' && (
            <>
              <h1>Voz</h1>
              <dl className="facts">
                <div>
                  <dt>Onde roda</dt>
                  <dd>A voz e o reconhecimento da sua fala rodam no servidor do Interview Lab. Sem microfone, você responde digitando.</dd>
                </div>
                <div>
                  <dt>Quem entrevista (inglês)</dt>
                  <dd>Kokoro: voz Heart para a entrevistadora, Michael para o entrevistador.</dd>
                </div>
                <div>
                  <dt>Coach (português)</dt>
                  <dd>
                    Kokoro em português, com a voz do gênero do coach: Alex para o coach, Dora para a coach.
                  </dd>
                </div>
                <div>
                  <dt>Reconhecimento da sua fala</dt>
                  <dd>Whisper (whisper.cpp), com detecção automática de português e inglês.</dd>
                </div>
                <div>
                  <dt>Avatares 3D</dt>
                  <dd>
                    {/* Créditos exigidos pela licença CC BY 4.0. */}
                    <a className="link-btn" href="https://vtubeme.com" target="_blank" rel="noreferrer">
                      VTubeMe
                    </a>{' '}
                    (CC BY 4.0)
                  </dd>
                </div>
              </dl>
            </>
          )}

          {section === 'session' && (
            <>
              <h1>Sessão</h1>
              <div className="field" style={{ maxWidth: 560 }}>
                <label htmlFor="english-level">Seu nível de inglês</label>
                <select
                  id="english-level"
                  value={englishLevel ?? ''}
                  disabled={englishLevel === null || savingLevel}
                  aria-describedby="english-level-hint"
                  onChange={(e) => void chooseLevel(e.target.value)}
                >
                  {englishLevel === null && <option value="">Carregando…</option>}
                  {CEFR_LEVELS.map((l) => (
                    <option key={l} value={l}>
                      {l} · {levelNames[l]}
                    </option>
                  ))}
                </select>
                <span className="field__hint" id="english-level-hint">
                  Muda como quem entrevista fala com você (frases, vocabulário e velocidade da voz) e como o coach ajuda.
                  Vale a partir da próxima entrevista.
                </span>
              </div>
              {levelError && (
                <p className="notice notice--error" role="alert">
                  {levelError}
                </p>
              )}

              <label className="setting-toggle">
                <input
                  type="checkbox"
                  checked={record === true}
                  disabled={record === null || savingRecord}
                  onChange={(e) => void chooseRecord(e.target.checked)}
                />
                <span>
                  <strong>Gravar a chamada em vídeo</strong>
                  <span>
                    Grava um vídeo com o avatar, a sua câmera e os dois áudios, para você rever depois. Fica guardado no
                    servidor do Interview Lab, visível só para você, em Minhas entrevistas. Vem desligada: sem ela, só a
                    transcrição e as legendas são salvas.
                    {shownLimit !== null && ` O vídeo de cada chamada vai até ${minutesLabel(shownLimit)}; depois disso a chamada, as legendas e a transcrição continuam, só o vídeo para.`}{' '}
                    Vale a partir da próxima chamada; os vídeos já gravados continuam guardados.
                  </span>
                </span>
              </label>
              {recordError && (
                <p className="notice notice--error" role="alert">
                  {recordError}
                </p>
              )}
            </>
          )}

          {section === 'profile' && <ProfileSection />}

          {section === 'admin' && isAdmin && (
            <>
              <h1>Administração</h1>
              <form
                className="field"
                style={{ maxWidth: 560 }}
                onSubmit={(e) => {
                  e.preventDefault();
                  void saveLimit();
                }}
              >
                <label htmlFor="video-limit">Limite de duração do vídeo por chamada</label>
                <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                  <input
                    id="video-limit"
                    type="number"
                    inputMode="numeric"
                    min={RECORDING_MAX_MINUTES.min}
                    max={RECORDING_MAX_MINUTES.max}
                    step={1}
                    value={limitText}
                    disabled={savingLimit}
                    aria-describedby="video-limit-hint"
                    style={{ width: 120 }}
                    onChange={(e) => {
                      setLimitText(e.target.value);
                      setLimitDone(false);
                    }}
                  />
                  <span>minutos</span>
                  <button
                    type="submit"
                    className="btn btn--primary"
                    disabled={savingLimit || !limitValid || limitValue === limitSaved}
                  >
                    {savingLimit ? 'Salvando…' : 'Salvar'}
                  </button>
                  {limitDone && !savingLimit && (
                    <span className="hint" role="status">
                      Salvo.
                    </span>
                  )}
                </div>
                <span className="field__hint" id="video-limit-hint">
                  Um número inteiro de {RECORDING_MAX_MINUTES.min} a {RECORDING_MAX_MINUTES.max} minutos. Ao chegar ao limite,
                  o vídeo para; a chamada, as legendas e a transcrição continuam. Vale para as chamadas que começarem depois
                  de salvar, e para todos os alunos.
                </span>
              </form>
              {limitError && (
                <p className="notice notice--error" role="alert">
                  {limitError}
                </p>
              )}
              <LevelProfilesAdmin />
            </>
          )}
        </main>
      </div>
    </div>
  );
}
