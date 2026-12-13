// Dica do Lobby: no site publicado, avisa que o Interview Lab também roda na máquina do aluno (voz e
// agente respondem mais rápido). Some quando o app já roda localmente (conector `interview-lab-local`)
// e depois que o aluno fecha a dica, lembrada por navegador em `localStorage`.

import { LOCAL_SERVER_NAME } from '../../shared/connectorNames.ts';

export const LOCAL_RUN_TIP_STORAGE_KEY = 'il.localRunTipDismissed';
/** O repositório público de distribuição: o README dele é o guia para rodar na sua máquina. */
export const PUBLIC_REPO_URL = 'https://github.com/euclidesgc/interview-lab-public';

/** The piece of `Storage` the tip uses (in tests, any object). */
export interface TipStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function local(): TipStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null; // storage blocked by the browser
  }
}

export function isLocalServer(serverName: string): boolean {
  return serverName === LOCAL_SERVER_NAME;
}

export function isLocalRunTipDismissed(storage: TipStorage | null = local()): boolean {
  try {
    return storage?.getItem(LOCAL_RUN_TIP_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function dismissLocalRunTip(storage: TipStorage | null = local()): void {
  try {
    storage?.setItem(LOCAL_RUN_TIP_STORAGE_KEY, '1');
  } catch {
    // storage full or blocked: the tip just comes back next time
  }
}

/**
 * Show the tip? Only once the connector status says which server this is (null while loading, so the
 * tip doesn't flash on a local run), only in the cloud, and only if this browser hasn't dismissed it.
 */
export function shouldShowLocalRunTip(serverName: string | null | undefined, dismissed: boolean): boolean {
  if (!serverName) return false;
  return !isLocalServer(serverName) && !dismissed;
}
