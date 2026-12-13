// Conector de IA: status ao vivo do agente do aluno ligado ao nosso MCP.
// Store fora do React, como o interview.tsx; os componentes leem com useConnector().

import { useSyncExternalStore } from 'react';
import type { ConnectorStatus } from '../../shared/types';

let status: ConnectorStatus | null = null;
const listeners = new Set<() => void>();

function set(s: ConnectorStatus) {
  status = s;
  for (const l of listeners) l();
}

export function refreshConnector(): Promise<void> {
  return window.api.web.connector
    .status()
    .then(set)
    .catch(() => {});
}

window.api.web.connector.onStatus(set);
window.api.web.onReconnect(() => void refreshConnector());
void refreshConnector();

/** Atualiza o store com o status que veio junto do token novo. */
export function setConnectorStatus(s: ConnectorStatus) {
  set(s);
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** null enquanto carrega. */
export function useConnector(): ConnectorStatus | null {
  return useSyncExternalStore(subscribe, () => status);
}
