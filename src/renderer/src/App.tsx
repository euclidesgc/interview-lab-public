import { useEffect, useRef, useState } from 'react';
import type { LobbyOptions } from '../../shared/types';
import type { CefrLevel } from '../../shared/levelProfiles';
import {
  keepAvailable,
  loadJobTargetId,
  loadSessionLevel,
  loadThemeIds,
  loadThemeMinutes,
  lobbyThemes,
  resolveJobTargetId,
  resolveThemeIds,
  saveJobTargetId,
  saveSessionLevel,
  saveThemeIds,
  saveThemeMinutes,
} from './lobbyChoice';
import { MediaProvider } from './media';
import { Lobby } from './screens/Lobby';
import { Settings, type SettingsSection } from './screens/Settings';
import { Call } from './screens/Call';
import { Report } from './screens/Report';
import { Sessions } from './screens/Sessions';
import { Content } from './screens/Content';
import { Jobs } from './screens/Jobs';

export type Screen = 'lobby' | 'settings' | 'call' | 'report' | 'sessions' | 'content' | 'jobs';
const screens: Screen[] = ['lobby', 'settings', 'call', 'report', 'sessions', 'content', 'jobs'];

function initialScreen(): Screen {
  const s = new URLSearchParams(window.location.search).get('screen');
  return screens.includes(s as Screen) ? (s as Screen) : 'lobby';
}

export function App() {
  const [screen, setScreen] = useState<Screen>(initialScreen);
  // Themes and company of the Lobby (null until `GET /api/lobby` answers).
  const [lobby, setLobby] = useState<LobbyOptions | null>(null);
  // The themes checked in the Lobby: the remembered ones, resolved once when the options arrive (so the
  // student can uncheck the last one). The call asks for this selection, also after a reload.
  const [themeIds, setThemeIds] = useState<string[]>([]);
  // Level of this session only (null = the saved level); kept in sessionStorage for a reload in the call.
  const [level, setLevel] = useState<CefrLevel | null>(() => loadSessionLevel());
  // The job target of the call (S9), remembered in `il.jobTargetId` and checked against `lobby.jobs`.
  const [jobTargetId, setJobTargetId] = useState<string | null>(null);
  // Minutes the student changed per theme (`il.themeMinutes`); the others use the theme's hint.
  const [themeMinutes, setThemeMinutes] = useState<Record<string, number>>(() => loadThemeMinutes());
  const [loadError, setLoadError] = useState<string | null>(null);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('connector');
  // Relatório de uma entrevista passada ("Minhas entrevistas"); null = a chamada que acabou.
  const [pastSessionId, setPastSessionId] = useState<string | null>(null);

  // A seção só importa ao abrir as configurações (ex.: o atalho "seu perfil" do início).
  const navigate = (next: Screen, section: SettingsSection = 'connector') => {
    setSettingsSection(section);
    setPastSessionId(null);
    setScreen(next);
  };
  const openPast = (sessionId: string) => {
    setPastSessionId(sessionId);
    setScreen('report');
  };

  useEffect(() => {
    window.api
      .lobbyOptions()
      .then((options) => {
        // The job first: its virtual theme is one of the themes the remembered ids are checked against.
        const jobId = resolveJobTargetId(loadJobTargetId(), options.jobs);
        const job = options.jobs?.find((j) => j.id === jobId) ?? null;
        setJobTargetId(jobId);
        setThemeIds(resolveThemeIds(loadThemeIds(undefined, options.maxThemes), lobbyThemes(options.themes, job), options.maxThemes));
        setLobby(options);
      })
      .catch((e: Error) => setLoadError(e.message));
  }, []);

  /** Reads the Lobby options again (jobs created or changed in "Vagas"); `pick` chooses a job. */
  const reloadLobby = async (pick?: string) => {
    try {
      const options = await window.api.lobbyOptions();
      const jobId = resolveJobTargetId(pick ?? jobTargetId, options.jobs);
      const job = options.jobs?.find((j) => j.id === jobId) ?? null;
      saveJobTargetId(jobId);
      setJobTargetId(jobId);
      const kept = keepAvailable(themeIds, lobbyThemes(options.themes, job));
      saveThemeIds(kept);
      setThemeIds(kept);
      setLobby(options);
      setLoadError(null);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e));
    }
  };

  const chooseThemes = (ids: string[]) => {
    saveThemeIds(ids);
    setThemeIds(ids);
  };
  const chooseLevel = (next: CefrLevel | null) => {
    saveSessionLevel(next);
    setLevel(next);
  };
  const chooseJob = (id: string | null) => {
    saveJobTargetId(id);
    setJobTargetId(id);
    if (!lobby) return;
    // A job without enough requirements (or none) takes the virtual theme out of the selection.
    const job = lobby.jobs?.find((j) => j.id === id) ?? null;
    const kept = keepAvailable(themeIds, lobbyThemes(lobby.themes, job));
    if (kept.length !== themeIds.length) chooseThemes(kept);
  };
  const chooseMinutes = (next: Record<string, number>) => {
    saveThemeMinutes(next);
    setThemeMinutes(next);
  };
  const job = lobby?.jobs?.find((j) => j.id === jobTargetId) ?? null;

  // Leaving "Vagas" by any path reads the Lobby options again (jobs created, archived or deleted there);
  // "Usar no Lobby" also picks its job.
  const pickJob = useRef<string | undefined>(undefined);
  const lastScreen = useRef<Screen>(screen);
  useEffect(() => {
    if (lastScreen.current === 'jobs' && screen !== 'jobs') {
      const pick = pickJob.current;
      pickJob.current = undefined;
      void reloadLobby(pick);
    }
    lastScreen.current = screen;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only on a screen change
  }, [screen]);

  return (
    <MediaProvider>
      {screen === 'lobby' && (
        <Lobby
          lobby={lobby}
          loadError={loadError}
          themeIds={themeIds}
          onThemesChange={chooseThemes}
          level={level}
          onLevelChange={chooseLevel}
          jobTargetId={jobTargetId}
          onJobChange={chooseJob}
          themeMinutes={themeMinutes}
          onThemeMinutesChange={chooseMinutes}
          onNavigate={navigate}
        />
      )}
      {screen === 'settings' && <Settings initialSection={settingsSection} onNavigate={navigate} />}
      {screen === 'call' && (
        <Call lobby={lobby} themeIds={themeIds} level={level} job={job} themeMinutes={themeMinutes} onNavigate={navigate} />
      )}
      {screen === 'report' && <Report key={pastSessionId ?? 'atual'} onNavigate={navigate} pastSessionId={pastSessionId} />}
      {screen === 'sessions' && <Sessions onNavigate={navigate} onOpen={openPast} />}
      {screen === 'content' && <Content onNavigate={navigate} />}
      {screen === 'jobs' && (
        <Jobs
          onNavigate={navigate}
          onBack={() => navigate('lobby')}
          onUseJob={(id) => {
            pickJob.current = id;
            navigate('lobby');
          }}
        />
      )}
    </MediaProvider>
  );
}
