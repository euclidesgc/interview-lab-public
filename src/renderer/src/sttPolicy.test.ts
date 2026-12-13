import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideVoicePlacement, type VoiceCapabilities } from '../../shared/voiceCapabilities.ts';
import {
  chooseSttModel,
  chooseSttPath,
  fallbackReason,
  isSuspiciousEmpty,
  parseSttDebug,
  probeOrder,
  probePassed,
  sttThreads,
  STT_TUNING,
  toSttProbeReport,
  turnTimeoutMs,
  type SttModelProbe,
  type SttProbeFailure,
} from './sttPolicy.ts';
import type { SttModel } from '../../shared/sttTelemetry.ts';

test('parseSttDebug reads only known values', () => {
  assert.deepEqual(parseSttDebug(''), { force: null, model: null, fault: null, tryBase: false });
  assert.deepEqual(parseSttDebug('?ilStt=browser&ilSttModel=base&ilSttFault=timeout&ilSttBase=1'), {
    force: 'browser',
    model: 'base',
    fault: 'timeout',
    tryBase: true,
  });
  assert.deepEqual(parseSttDebug('?ilStt=server&ilSttModel=small'), { force: 'server', model: 'small', fault: null, tryBase: false });
  assert.deepEqual(parseSttDebug('?ilStt=gpu&ilSttModel=large&ilSttFault=boom&ilSttBase=yes'), { force: null, model: null, fault: null, tryBase: false });
  for (const f of ['load', 'probe', 'turn', 'timeout', 'empty', 'slow']) assert.equal(parseSttDebug(`?ilSttFault=${f}`).fault, f);
});

test('sttThreads: min(8, cores), at least 1', () => {
  assert.deepEqual([null, undefined, 0, 1, 2, 4, 6.9, 8, 10, 64].map(sttThreads), [1, 1, 1, 1, 2, 4, 6, 8, 8, 8]);
});

test('turnTimeoutMs: base + multiplier × rtf × audio, with a floor on rtf and a cap', () => {
  const { turnBaseMs, turnRtfMultiplier, turnMinRtf, turnMaxMs } = STT_TUNING;
  assert.equal(turnTimeoutMs(0, 0.5), turnBaseMs);
  assert.equal(turnTimeoutMs(4, 0.5), turnBaseMs + turnRtfMultiplier * 0.5 * 4000); // 10 s
  assert.equal(turnTimeoutMs(4, 0.1), turnBaseMs + turnRtfMultiplier * turnMinRtf * 4000, 'rtf mínimo');
  assert.equal(turnTimeoutMs(4, Number.NaN), turnBaseMs + turnRtfMultiplier * 1 * 4000, 'rtf inválido conta como 1');
  assert.equal(turnTimeoutMs(4, Number.POSITIVE_INFINITY), turnBaseMs + turnRtfMultiplier * 1 * 4000);
  assert.equal(turnTimeoutMs(120, 0.9), turnMaxMs, 'teto');
});

test('probeOrder: only small by default, small then base with tryBase, or only the forced model', () => {
  assert.equal(STT_TUNING.tryBase, false);
  assert.deepEqual(probeOrder(null), ['small']);
  assert.deepEqual(probeOrder(null, false), ['small']);
  assert.deepEqual(probeOrder(null, true), ['small', 'base']);
  assert.deepEqual(probeOrder('base'), ['base']);
  assert.deepEqual(probeOrder('base', true), ['base']);
  assert.deepEqual(probeOrder('small', false), ['small']);
});

const ok = (model: SttModel, ms: number, audioS = 4, loadMs = 2000, warmMs = 3000): SttModelProbe => ({ model, ok: true, loadMs, warmMs, ms, audioS, passes: 1 });
const fail = (model: SttModel, failure: SttProbeFailure, loadMs: number | null = null): SttModelProbe => ({
  model,
  ok: false,
  failure,
  loadMs,
});

test('probePassed: works and below the limit; forced ignores the limit', () => {
  assert.equal(probePassed(ok('small', 2000)), true); // rtf 0.5
  assert.equal(probePassed(ok('small', 4000)), false); // rtf 1 (limite é < 1)
  assert.equal(probePassed(ok('small', 8000)), false);
  assert.equal(probePassed(ok('small', 8000), true), true);
  assert.equal(probePassed(ok('small', 1000, 0), true), false, 'sem áudio não há rtf');
  assert.equal(probePassed(fail('small', 'load_failed'), true), false);
});

test('chooseSttModel: first model that passes', () => {
  assert.deepEqual(chooseSttModel([ok('small', 2000)]), { model: 'small', result: 'ok', probe: { ok: true, rtf: 0.5 } });
  assert.deepEqual(chooseSttModel([ok('small', 6000), ok('base', 1200)]), { model: 'base', result: 'ok', probe: { ok: true, rtf: 0.3 } });
  assert.deepEqual(chooseSttModel([fail('small', 'load_failed'), ok('base', 1200)]), { model: 'base', result: 'ok', probe: { ok: true, rtf: 0.3 } });
});

test('chooseSttModel: both slow → slow with the smallest rtf; all failed → last failure', () => {
  assert.deepEqual(chooseSttModel([ok('small', 8000), ok('base', 5000)]), { model: null, result: 'slow', probe: { ok: true, rtf: 1.25 } });
  assert.deepEqual(chooseSttModel([fail('small', 'load_timeout'), ok('base', 6000)]), { model: null, result: 'slow', probe: { ok: true, rtf: 1.5 } });
  assert.deepEqual(chooseSttModel([fail('small', 'load_failed'), fail('base', 'bad_text', 900)]), { model: null, result: 'bad_text', probe: { ok: false } });
  assert.deepEqual(chooseSttModel([]), { model: null, result: 'probe_failed', probe: { ok: false } });
  // Funcionou, mas sem duração de áudio: rtf infinito → lento.
  assert.deepEqual(chooseSttModel([ok('small', 1000, 0)]), { model: null, result: 'slow', probe: { ok: true, rtf: Number.POSITIVE_INFINITY } });
});

test('chooseSttModel: a forced model skips the limit and reports rtf 0', () => {
  assert.deepEqual(chooseSttModel([ok('base', 9000)], 'base'), { model: 'base', result: 'ok', probe: { ok: true, rtf: 0 } });
  assert.deepEqual(chooseSttModel([fail('base', 'probe_timeout')], 'base'), { model: null, result: 'probe_timeout', probe: { ok: false } });
});

const caps: VoiceCapabilities = {
  webgpu: { state: 'ok', vendor: 'apple', architecture: 'metal-3' },
  crossOriginIsolated: true,
  cores: 8,
  deviceMemoryGb: 8,
  browser: 'chrome',
};

test('end to end: probes → chooseSttModel → decideVoicePlacement', () => {
  const stt = (probes: SttModelProbe[], c: VoiceCapabilities = caps) => decideVoicePlacement(c, { stt: chooseSttModel(probes).probe }).stt;
  assert.deepEqual(stt([ok('small', 2000)]), { where: 'browser', reason: 'ok' });
  assert.deepEqual(stt([ok('small', 6000), ok('base', 1200)]), { where: 'browser', reason: 'ok' });
  assert.deepEqual(stt([ok('small', 8000), ok('base', 5000)]), { where: 'server', reason: 'probe_slow' });
  assert.deepEqual(stt([ok('small', 1000, 0)]), { where: 'server', reason: 'probe_slow' });
  assert.deepEqual(stt([fail('small', 'load_failed'), fail('base', 'worker_failed')]), { where: 'server', reason: 'probe_failed' });
  assert.deepEqual(stt([ok('small', 2000)], { ...caps, cores: 2 }), { where: 'server', reason: 'few_cores' });
  assert.deepEqual(stt([ok('small', 2000)], { ...caps, crossOriginIsolated: false }), { where: 'server', reason: 'not_isolated' });
  // Modelo forçado: rtf 0 passa no limite da decisão.
  assert.deepEqual(decideVoicePlacement(caps, { stt: chooseSttModel([ok('base', 9000)], 'base').probe }).stt, { where: 'browser', reason: 'ok' });
});

test('toSttProbeReport: rounded numbers, model only when the browser was chosen', () => {
  const probes = [ok('small', 6123, 4, 1500.6, 3000.4), ok('base', 1234, 4, 800.4, 1200.6)];
  const choice = chooseSttModel(probes);
  const placement = decideVoicePlacement(caps, { stt: choice.probe }).stt;
  assert.deepEqual(toSttProbeReport(probes, choice, 8, placement), {
    result: 'ok',
    model: 'base',
    threads: 8,
    loadMs: 800,
    firstMs: 1201,
    rtf: { small: 1.531, base: 0.309 },
  });
  // Mesmo com um modelo escolhido, a decisão final no servidor deixa model null.
  assert.equal(toSttProbeReport(probes, choice, 8, { where: 'server', reason: 'few_cores' }).model, null);

  // Nenhum passou: números do último testado.
  const slow = [ok('small', 8000, 4, 1500, 3000), ok('base', 5000, 4, 700, 900)];
  const slowChoice = chooseSttModel(slow);
  assert.deepEqual(toSttProbeReport(slow, slowChoice, 4, decideVoicePlacement(caps, { stt: slowChoice.probe }).stt), {
    result: 'slow',
    model: null,
    threads: 4,
    loadMs: 700,
    firstMs: 900,
    rtf: { small: 2, base: 1.25 },
  });

  // Falha na carga do último: sem firstMs; o modelo não medido fica null no rtf.
  const failed = [ok('small', 8000, 4), fail('base', 'load_failed', 432.7)];
  const failedChoice = chooseSttModel(failed);
  assert.deepEqual(toSttProbeReport(failed, failedChoice, 2, { where: 'server', reason: 'probe_slow' }), {
    result: 'slow',
    model: null,
    threads: 2,
    loadMs: 433,
    firstMs: null,
    rtf: { small: 2, base: null },
  });
  const none = [fail('small', 'worker_failed')];
  assert.deepEqual(toSttProbeReport(none, chooseSttModel(none), 8, { where: 'server', reason: 'probe_failed' }), {
    result: 'worker_failed',
    model: null,
    threads: 8,
    loadMs: null,
    firstMs: null,
    rtf: { small: null, base: null },
  });
});

test('chooseSttPath: force server wins, browser needs the model ready', () => {
  const browser = { where: 'browser' as const, reason: 'ok' as const };
  const server = { where: 'server' as const, reason: 'few_cores' as const };
  const base = { placement: browser, ready: true, disabled: false, force: null };
  assert.equal(chooseSttPath(base), 'browser');
  assert.equal(chooseSttPath({ ...base, force: 'server' }), 'server');
  assert.equal(chooseSttPath({ ...base, ready: false }), 'server');
  assert.equal(chooseSttPath({ ...base, disabled: true }), 'server');
  assert.equal(chooseSttPath({ ...base, placement: null }), 'server');
  assert.equal(chooseSttPath({ ...base, placement: server }), 'server');
  assert.equal(chooseSttPath({ ...base, placement: server, force: 'browser' }), 'browser');
  assert.equal(chooseSttPath({ ...base, placement: null, force: 'browser' }), 'browser');
  assert.equal(chooseSttPath({ ...base, force: 'browser', ready: false }), 'server');
  assert.equal(chooseSttPath({ ...base, force: 'browser', disabled: true }), 'server');
});

test('isSuspiciousEmpty: empty text with voice and a decoded language goes to the server', () => {
  const min = STT_TUNING.suspiciousEmptyVoicedMs;
  assert.equal(isSuspiciousEmpty({ text: '', language: null }, 5000), false, 'silêncio barrado antes do Whisper');
  assert.equal(isSuspiciousEmpty({ text: '', language: 'en' }, min), true);
  assert.equal(isSuspiciousEmpty({ text: '  ', language: 'pt' }, 3000), true);
  assert.equal(isSuspiciousEmpty({ text: '', language: 'en' }, min - 1), false, 'pouca voz');
  assert.equal(isSuspiciousEmpty({ text: 'Yes.', language: 'en' }, 3000), false);
});

test('fallbackReason maps the browser error name', () => {
  const err = (name: string) => Object.assign(new Error('x'), { name });
  assert.equal(fallbackReason(err('SttTimeoutError')), 'timeout');
  assert.equal(fallbackReason(err('SttBusyError')), 'busy');
  assert.equal(fallbackReason(err('SttPromptError')), 'prompt');
  assert.equal(fallbackReason(new Error('boom')), 'error');
  assert.equal(fallbackReason(null), 'error');
  assert.equal(fallbackReason(undefined), 'error');
  assert.equal(fallbackReason('SttTimeoutError'), 'error');
});
