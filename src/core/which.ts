// Acha um executável no PATH (o whisper-server, quando IL_WHISPER_BIN é só um nome).

import { accessSync, constants } from 'node:fs';
import path from 'node:path';

/** Caminho absoluto de um executável no PATH de `env`, ou null. */
export function which(cmd: string, env: NodeJS.ProcessEnv = process.env): string | null {
  for (const dir of (env.PATH ?? '').split(':')) {
    if (!dir) continue;
    const full = path.join(dir, cmd);
    try {
      accessSync(full, constants.X_OK);
      return full;
    } catch {
      // segue procurando
    }
  }
  return null;
}
