import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  HF_VOICES_PREFIX,
  KOKORO_MODEL_ROOT,
  KOKORO_REV,
  KOKORO_VOICES_DIR,
  KOKORO_VOICES_VERSION,
  ORT_WASM_DIR,
  ORT_WEB_VERSION,
  rewriteVoiceUrl,
} from './voiceAssetPaths.ts';

const pkg = (p: string) => JSON.parse(readFileSync(new URL(`../../node_modules/${p}/package.json`, import.meta.url), 'utf8')).version;

test('versions match the installed packages and the assets script', () => {
  assert.equal(KOKORO_VOICES_VERSION, pkg('kokoro-js'));
  // O onnxruntime-web do topo é o do transformers (o do vad-web fica aninhado em node_modules/@ricky0123).
  assert.equal(ORT_WEB_VERSION, pkg('onnxruntime-web'));
  const script = readFileSync(new URL('../../scripts/voice-assets.mjs', import.meta.url), 'utf8');
  assert.match(script, new RegExp(`KOKORO_REV = '${KOKORO_REV}'`));
  const docker = readFileSync(new URL('../../Dockerfile', import.meta.url), 'utf8');
  assert.ok(docker.includes(KOKORO_REV), 'Dockerfile usa a mesma revisão do Kokoro');
});

test('paths live under /voice-assets', () => {
  assert.equal(KOKORO_MODEL_ROOT, '/voice-assets/kokoro/');
  assert.equal(KOKORO_VOICES_DIR, `/voice-assets/kokoro-voices/${KOKORO_VOICES_VERSION}/`);
  assert.equal(ORT_WASM_DIR, `/voice-assets/ort/${ORT_WEB_VERSION}/`);
});

test('rewriteVoiceUrl only rewrites the fixed Hugging Face voice URL', () => {
  assert.equal(rewriteVoiceUrl(`${HF_VOICES_PREFIX}af_heart.bin`), `${KOKORO_VOICES_DIR}af_heart.bin`);
  assert.equal(rewriteVoiceUrl(`${HF_VOICES_PREFIX}am_michael.bin`), `${KOKORO_VOICES_DIR}am_michael.bin`);
  assert.equal(rewriteVoiceUrl('https://huggingface.co/other/voices/af_heart.bin'), null);
  assert.equal(rewriteVoiceUrl(`${HF_VOICES_PREFIX}../x.bin`), null);
  assert.equal(rewriteVoiceUrl(`${HF_VOICES_PREFIX}af_heart.bin?x=1`), null);
  assert.equal(rewriteVoiceUrl(`${HF_VOICES_PREFIX}AF_HEART.bin`), null);
  assert.equal(rewriteVoiceUrl('/voice-assets/kokoro/x/config.json'), null);
});
