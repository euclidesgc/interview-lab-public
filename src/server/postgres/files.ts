// Arquivos das sessões num servidor S3 próprio (Garage na homologação e no ambiente local), num
// bucket privado: só o servidor tem a chave e nenhum arquivo tem endereço público.
//
//   users/<userId>/sessions/<pasta>/<arquivo>
//
// - A chave é sempre montada aqui, a partir do usuário do login e de nomes já conferidos; reenviar o
//   mesmo arquivo grava por cima (não sobram versões antigas).
// - Envio: arquivos pequenos vão num pedido só, da memória (o SDK repete sozinho em falha passageira);
//   os maiores (o vídeo) vão em stream direto do disco, sem carregar o arquivo na memória.
// - Leitura: os pequenos vêm inteiros, com teto de tamanho; o vídeo sai por faixas (GET com `Range`).
// - Toda falha vira `StorageError` com o erro do SDK em `cause`. A mensagem leva só o nome do erro e o
//   status HTTP, nunca o endereço nem a chave.

import { CreateBucketCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { StorageError } from '../storage';
import { isTransient, storageError } from './errors';

export interface S3Opts {
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
}

/** Até este tamanho o arquivo sobe da memória; acima, em stream do disco. */
const BUFFERED_UPLOAD_MAX = 5 * 1024 * 1024;
const SMALL_TIMEOUT_MS = 60_000;
/** Prazo do envio em stream: uma folga fixa mais o tempo do arquivo a pelo menos ~50 KB/s. */
const streamTimeoutMs = (bytes: number) => 120_000 + Math.ceil(bytes / 50);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface SdkError {
  name?: unknown;
  code?: unknown;
  $metadata?: { httpStatusCode?: unknown };
  errors?: { code?: unknown }[];
}

function httpStatus(e: unknown): number | null {
  const s = (e as SdkError | null)?.$metadata?.httpStatusCode;
  return typeof s === 'number' ? s : null;
}

function isMissing(e: unknown): boolean {
  const name = (e as SdkError | null)?.name;
  return name === 'NotFound' || name === 'NoSuchKey' || name === 'NoSuchBucket' || httpStatus(e) === 404;
}

/** Resumo de um erro do SDK que pode ir para o log e para a mensagem. */
export function describeS3Error(e: unknown): string {
  const x = e as SdkError | null;
  const status = httpStatus(e);
  const code = typeof x?.code === 'string' ? x.code : x?.errors?.find((i) => typeof i?.code === 'string')?.code;
  const raw = typeof code === 'string' && code ? code : typeof x?.name === 'string' ? x.name : '';
  const name = /^[A-Za-z0-9._-]{1,60}$/.test(raw) && raw !== 'Error' && raw !== 'Unknown' && raw !== 'UnknownError' ? raw : '';
  if (status) return name ? `${name}, HTTP ${status}` : `HTTP ${status}`;
  return name || 'sem resposta';
}

/** Falha passageira: sem resposta (rede, prazo) ou o servidor respondeu 5xx, 408 ou 429. */
export function isTransientS3Error(e: unknown): boolean {
  const status = httpStatus(e);
  return status === null || status >= 500 || status === 408 || status === 429;
}

function s3Error(what: string, e: unknown): StorageError {
  return storageError(`O servidor de arquivos (S3) falhou ao ${what} (${describeS3Error(e)}).`, e, isTransientS3Error(e));
}

/** Problema de configuração do S3 visto na subida (bucket que não existe, chave recusada): definitivo. */
export class S3SetupError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'S3SetupError';
  }
}

export class S3Files {
  readonly bucket: string;
  private readonly client: S3Client;

  constructor(o: S3Opts) {
    this.bucket = o.bucket;
    this.client = new S3Client({
      endpoint: o.endpoint,
      region: o.region,
      credentials: { accessKeyId: o.accessKeyId, secretAccessKey: o.secretAccessKey },
      // Servidor próprio não resolve `<bucket>.<host>`.
      forcePathStyle: true,
      // Só os checksums que o protocolo exige: o envio em stream com checksum no fim do corpo
      // (o padrão novo do SDK) nem todo servidor compatível com S3 aceita.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      requestHandler: { connectionTimeout: 5000 },
      maxAttempts: 3,
      // O SDK avisa no console a cada envio em stream que falha; quem registra as falhas é quem chama.
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    });
  }

  /** Chave de um arquivo de sessão. Quem chama já conferiu o usuário, a pasta e o nome. */
  static key(userId: string, folder: string, name: string): string {
    return `users/${userId}/sessions/${folder}/${name}`;
  }

  /**
   * Confere que o bucket existe e que a chave o alcança. `create`: se não existir, cria (só fora de
   * produção; lá o bucket e a chave restrita a ele são da infraestrutura). Lança `S3SetupError` com
   * mensagem pt-BR no que é definitivo e `StorageError` no que pode ser passageiro.
   */
  async checkBucket(create: boolean): Promise<'existe' | 'criado'> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }), { abortSignal: AbortSignal.timeout(15_000) });
      return 'existe';
    } catch (e) {
      const status = httpStatus(e);
      if (status === 401 || status === 403) {
        throw new S3SetupError(`o servidor S3 recusou a chave (S3_ACCESS_KEY_ID e S3_SECRET_ACCESS_KEY) ou ela não tem acesso ao bucket "${this.bucket}".`, { cause: e });
      }
      if (!isMissing(e)) {
        if (isTransientS3Error(e)) throw s3Error(`conferir o bucket "${this.bucket}"`, e);
        throw new S3SetupError(`o servidor S3 não aceitou a consulta ao bucket "${this.bucket}" (${describeS3Error(e)}). Confira S3_ENDPOINT e S3_REGION.`, { cause: e });
      }
    }
    if (!create) {
      throw new S3SetupError(
        `o bucket "${this.bucket}" não existe no servidor S3. Em produção o servidor não cria buckets: ` +
          'peça à infraestrutura para criar o bucket e liberar a chave (S3_ACCESS_KEY_ID) nele.',
      );
    }
    try {
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }), { abortSignal: AbortSignal.timeout(15_000) });
    } catch (e) {
      // Outra instância pode ter criado no meio: vale o que ficou.
      const name = (e as SdkError).name;
      if (name !== 'BucketAlreadyOwnedByYou' && name !== 'BucketAlreadyExists') {
        if (isTransientS3Error(e)) throw s3Error(`criar o bucket "${this.bucket}"`, e);
        throw new S3SetupError(`não foi possível criar o bucket "${this.bucket}" no servidor S3 (${describeS3Error(e)}).`, { cause: e });
      }
    }
    return 'criado';
  }

  /** `checkBucket` com novas tentativas enquanto o servidor S3 não responde (ele pode estar subindo junto). */
  async checkBucketWithRetry(create: boolean, log: (m: string) => void, waits: number[]): Promise<'existe' | 'criado'> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.checkBucket(create);
      } catch (e) {
        if (!isTransient(e)) throw e;
        if (attempt >= waits.length) throw new S3SetupError(`o servidor S3 não respondeu (${describeS3Error((e as Error).cause)}). Confira S3_ENDPOINT.`, { cause: e });
        log(`servidor S3 indisponível (${describeS3Error((e as Error).cause)}); nova tentativa em ${waits[attempt] / 1000} s`);
        await sleep(waits[attempt]);
      }
    }
  }

  /** Envia um arquivo do disco (grava por cima se já existe). Devolve o tamanho enviado. */
  async upload(key: string, file: string, contentType: string): Promise<number> {
    try {
      const size = (await stat(file)).size;
      if (size <= BUFFERED_UPLOAD_MAX) {
        const body = await readFile(file);
        await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentLength: body.length, ContentType: contentType }), {
          abortSignal: AbortSignal.timeout(SMALL_TIMEOUT_MS),
        });
        return body.length;
      }
      // Stream do disco com o tamanho declarado: se o arquivo mudar no meio, o servidor recusa o pedido.
      const body = createReadStream(file, { start: 0, end: size - 1 });
      try {
        await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentLength: size, ContentType: contentType }), {
          abortSignal: AbortSignal.timeout(streamTimeoutMs(size)),
        });
      } finally {
        body.destroy();
      }
      return size;
    } catch (e) {
      throw s3Error('enviar um arquivo', e);
    }
  }

  /** Conteúdo inteiro de um arquivo pequeno, ou null se ele não existe. Lança se passar de `maxBytes`. */
  async read(key: string, maxBytes: number): Promise<Buffer | null> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), SMALL_TIMEOUT_MS);
    try {
      const r = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }), { abortSignal: ctrl.signal });
      if ((r.ContentLength ?? 0) > maxBytes) {
        ctrl.abort();
        throw new StorageError('Um arquivo de sessão no S3 é maior do que o esperado.');
      }
      const body = r.Body ? Buffer.from(await r.Body.transformToByteArray()) : Buffer.alloc(0);
      if (body.length > maxBytes) throw new StorageError('Um arquivo de sessão no S3 é maior do que o esperado.');
      return body;
    } catch (e) {
      if (e instanceof StorageError) throw e;
      if (isMissing(e)) return null;
      throw s3Error('ler um arquivo', e);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Stream dos bytes [start, end] (inclusive) de um arquivo de `total` bytes, com um GET com `Range`.
   * Quem chama já mandou os cabeçalhos com o tamanho exato, então qualquer resposta fora do esperado
   * (arquivo de outro tamanho, corpo curto) derruba o stream. Destruir o stream cancela a leitura.
   */
  stream(key: string, start: number, end: number, total: number): Readable {
    const ctrl = new AbortController();
    const client = this.client;
    const bucket = this.bucket;
    async function* gen() {
      const expect = end - start + 1;
      let got = 0;
      try {
        const r = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=${start}-${end}` }), { abortSignal: ctrl.signal });
        if (r.ContentRange !== `bytes ${start}-${end}/${total}` || !r.Body) {
          throw new StorageError('O servidor de arquivos (S3) devolveu uma faixa diferente da pedida.');
        }
        for await (const chunk of r.Body as unknown as AsyncIterable<Uint8Array>) {
          got += chunk.length;
          if (got > expect) throw new StorageError('O servidor de arquivos (S3) mandou bytes a mais.');
          yield Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length);
        }
      } catch (e) {
        if (e instanceof StorageError) throw e;
        throw s3Error('ler uma faixa de um arquivo', e);
      } finally {
        ctrl.abort();
      }
      if (got !== expect) throw new StorageError(`O servidor de arquivos (S3) cortou a resposta (${got} de ${expect} bytes).`);
    }
    const out = Readable.from(gen(), { objectMode: false });
    // O vídeo é lido aos saltos: o navegador abandona pedidos o tempo todo, inclusive antes da resposta.
    out.on('close', () => ctrl.abort());
    return out;
  }

  /** Fecha as conexões abertas com o servidor S3. */
  destroy() {
    this.client.destroy();
  }
}
