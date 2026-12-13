import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkAudio, chooseTtsPath, parseTtsDebug, sentenceTimeoutMs, toProbeReport, toVoiceProbe, TTS_TUNING } from './ttsPolicy.ts';

test('parseTtsDebug reads only known values', () => {
  assert.deepEqual(parseTtsDebug(''), { force: null, fault: null });
  assert.deepEqual(parseTtsDebug('?ilTts=browser'), { force: 'browser', fault: null });
  assert.deepEqual(parseTtsDebug('?ilTts=server&ilTtsFault=sentence'), { force: 'server', fault: 'sentence' });
  assert.deepEqual(parseTtsDebug('?ilTts=gpu&ilTtsFault=boom'), { force: null, fault: null });
  for (const f of ['load', 'probe', 'silent', 'nan']) assert.equal(parseTtsDebug(`?ilTtsFault=${f}`).fault, f);
});

function tone(n: number, amp: number) {
  return Float32Array.from({ length: n }, (_, i) => amp * Math.sin(i / 5));
}

test('checkAudio rejects empty, NaN/Infinity and silence', () => {
  assert.equal(checkAudio(new Float32Array(0)).problem, 'empty');
  const nan = tone(1000, 0.5);
  nan[10] = Number.NaN;
  assert.equal(checkAudio(nan).problem, 'nan');
  const inf = tone(1000, 0.5);
  inf[999] = Number.POSITIVE_INFINITY;
  assert.equal(checkAudio(inf).problem, 'nan');
  assert.equal(checkAudio(new Float32Array(1000)).problem, 'silent');
  assert.equal(checkAudio(tone(1000, TTS_TUNING.minPeak / 2)).problem, 'silent');
  const ok = checkAudio(tone(1000, 0.5));
  assert.equal(ok.ok, true);
  assert.ok(ok.peak > 0.49 && ok.rms > 0.3);
});

test('probe outcome becomes a VoiceProbe and a telemetry report', () => {
  const good = { ok: true as const, loadMs: 1234.4, warmMs: 2400, probeMs: 500, audioS: 4 };
  assert.deepEqual(toVoiceProbe(good), { ok: true, rtf: 0.125 });
  assert.deepEqual(toProbeReport(good, { where: 'browser', reason: 'ok' }), { result: 'ok', loadMs: 1234, firstMs: 2400, rtf: 0.125 });
  assert.equal(toProbeReport({ ...good, probeMs: 4000 }, { where: 'server', reason: 'probe_slow' }).result, 'slow');
  assert.deepEqual(toVoiceProbe({ ...good, audioS: 0 }), { ok: true, rtf: Number.POSITIVE_INFINITY });
  assert.equal(toProbeReport({ ...good, audioS: 0 }, { where: 'server', reason: 'probe_slow' }).rtf, null);
  const bad = { ok: false as const, failure: 'bad_audio' as const, loadMs: 900 };
  assert.deepEqual(toVoiceProbe(bad), { ok: false });
  assert.deepEqual(toProbeReport(bad, { where: 'server', reason: 'probe_failed' }), { result: 'bad_audio', loadMs: 900, firstMs: null, rtf: null });
});

test('chooseTtsPath: only when ready and chosen for that voice, force wins over the plan', () => {
  const browser = { where: 'browser' as const, reason: 'ok' as const };
  const server = { where: 'server' as const, reason: 'no_webgpu' as const };
  const base = { placement: browser, ready: true, disabled: false, force: null };
  assert.equal(chooseTtsPath(base), 'browser');
  assert.equal(chooseTtsPath({ ...base, ready: false }), 'server');
  assert.equal(chooseTtsPath({ ...base, disabled: true }), 'server');
  assert.equal(chooseTtsPath({ ...base, placement: null }), 'server');
  assert.equal(chooseTtsPath({ ...base, placement: server }), 'server');
  assert.equal(chooseTtsPath({ ...base, placement: server, force: 'browser' }), 'browser');
  assert.equal(chooseTtsPath({ ...base, force: 'server' }), 'server');
  assert.equal(chooseTtsPath({ ...base, force: 'browser', ready: false }), 'server');
});

test('parseTtsDebug accepts the coach faults', () => {
  assert.equal(parseTtsDebug('?ilTtsFault=phonemes').fault, 'phonemes');
  assert.equal(parseTtsDebug('?ilTtsFault=sentence-silent').fault, 'sentence-silent');
});

test('sentence timeout grows with the text', () => {
  assert.equal(sentenceTimeoutMs(''), TTS_TUNING.sentenceBaseMs);
  assert.ok(sentenceTimeoutMs('x'.repeat(300)) > sentenceTimeoutMs('x'.repeat(30)));
});
