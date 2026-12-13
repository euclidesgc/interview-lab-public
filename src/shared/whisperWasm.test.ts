// Consistência do Whisper do navegador, sem compilar nada: versão × fontes do binding, version.json ×
// Dockerfile, e os caminhos em /voice-assets. (O teste que roda o .wasm é wasm/whisper/binding.test.ts.)

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import info from '../../wasm/whisper/version.json' with { type: 'json' };
import { WHISPER_WASM_VERSION, whisperModelUrl, whisperWasmUrl } from './whisperWasm.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const wasmDir = path.join(root, 'wasm/whisper');
const dockerfile = readFileSync(path.join(root, 'Dockerfile'), 'utf8');

/** Tudo o que muda os bytes do .wasm/.mjs. Mudou? Suba `version` e atualize `sourcesSha256`. */
export function whisperSourcesSha256(): string {
  const h = createHash('sha256');
  for (const f of ['binding.cpp', 'CMakeLists.txt', 'build.sh', 'whisper.cpp-optional-pthread.patch']) {
    h.update(f).update('\0').update(readFileSync(path.join(wasmDir, f))).update('\0');
  }
  h.update(JSON.stringify({ whisperCpp: info.whisperCpp, emsdk: info.emsdk, poolSize: info.poolSize }));
  return h.digest('hex');
}

test('fontes do binding batem com a versão (caminho imutável)', () => {
  assert.equal(
    whisperSourcesSha256(),
    info.sourcesSha256,
    'wasm/whisper mudou: suba "version" em version.json (o caminho servido tem cache imutável) e ' +
      `ponha "sourcesSha256": "${whisperSourcesSha256()}"`,
  );
});

test('Dockerfile usa as mesmas versões do version.json', () => {
  assert.match(dockerfile, new RegExp(`ARG EMSDK_IMAGE=emscripten/emsdk:${info.emsdk.replace(/\./g, '\\.')}@sha256:[0-9a-f]{64}`));
  assert.match(dockerfile, new RegExp(`ARG WHISPER_REV=${info.models.revision}\\n`));
  assert.match(dockerfile, new RegExp(`ARG WHISPER_CPP_COMMIT=${info.whisperCpp.commit}\\n`));
  assert.match(dockerfile, new RegExp(`ARG WHISPER_CPP_TAG=${info.whisperCpp.tag.replace(/\./g, '\\.')}\\n`));
  const served = /ARG WHISPER_WASM_MODELS="([^"]*)"/.exec(dockerfile)?.[1].split(/\s+/) ?? [];
  assert.deepEqual(served.sort(), Object.keys(info.models.files).sort());
  for (const [name, m] of Object.entries(info.models.files)) {
    assert.equal(m.file, `ggml-${name}.bin`);
    assert.match(dockerfile, new RegExp(`${name.replace(/\./g, '\\.')}\\)\\s+echo ${m.sha256} ;;`));
  }
});

test('caminhos em /voice-assets/whisper', () => {
  assert.match(WHISPER_WASM_VERSION, /^[0-9][0-9A-Za-z.-]*$/);
  assert.equal(whisperWasmUrl('mt'), `/voice-assets/whisper/wasm/${info.version}/mt/whisper-wasm.mjs`);
  assert.equal(whisperWasmUrl('st'), `/voice-assets/whisper/wasm/${info.version}/st/whisper-wasm.mjs`);
  assert.equal(
    whisperModelUrl('small-q5_1'),
    `/voice-assets/whisper/models/${info.models.revision}/ggml-small-q5_1.bin`,
  );
});
