// Erros do armazenamento Postgres + S3: sempre `StorageError` (storage.ts), com o erro do driver ou do
// SDK em `cause` e uma marca dizendo se a falha é passageira (vale tentar de novo daqui a pouco).

import { StorageError } from '../storage';

interface Marked {
  transient?: boolean;
}

export function storageError(message: string, cause: unknown, transient: boolean): StorageError {
  const e = new StorageError(message, { cause });
  (e as Marked).transient = transient;
  return e;
}

/** Falha passageira do banco ou do S3 (sem resposta, reiniciando, 5xx). */
export function isTransient(e: unknown): boolean {
  return e instanceof StorageError && (e as Marked).transient === true;
}
