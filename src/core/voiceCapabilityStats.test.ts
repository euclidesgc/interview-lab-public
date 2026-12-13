import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideVoicePlacement, type VoiceCapabilities } from '../shared/voiceCapabilities.ts';
import { coreBucket, firstMsBucket, loadMsBucket, MAX_ARCHITECTURES, rtfBucket, VoiceCapabilityStats } from './voiceCapabilityStats.ts';

function report(c: VoiceCapabilities) {
  return { capabilities: c, plan: decideVoicePlacement(c) };
}

const mac: VoiceCapabilities = {
  webgpu: { state: 'ok', vendor: 'apple', architecture: 'metal-3' },
  crossOriginIsolated: true,
  cores: 10,
  deviceMemoryGb: 8,
  browser: 'chrome',
};
const weak: VoiceCapabilities = {
  webgpu: { state: 'unsupported', vendor: null, architecture: null },
  crossOriginIsolated: false,
  cores: 2,
  deviceMemoryGb: null,
  browser: 'firefox',
};

test('core buckets', () => {
  assert.deepEqual([null, 1, 2, 3, 4, 5, 6, 8, 11, 12, 64].map(coreBucket), ['unknown', '1-2', '1-2', '3', '4-5', '4-5', '6-7', '8-11', '8-11', '12+', '12+']);
});

test('counts reports by closed values', () => {
  const s = new VoiceCapabilityStats();
  assert.equal(s.summary().reports, 0);
  s.add(report(mac));
  s.add(report(mac));
  s.add(report(weak));
  const x = s.summary();
  assert.equal(x.reports, 3);
  assert.equal(x.webgpu.ok, 2);
  assert.equal(x.webgpu.unsupported, 1);
  assert.equal(x.gpuVendor.apple, 2);
  assert.deepEqual(x.gpuArchitecture, { 'metal-3': 2 });
  assert.deepEqual(x.crossOriginIsolated, { yes: 2, no: 1 });
  assert.equal(x.cores['8-11'], 2);
  assert.equal(x.cores['1-2'], 1);
  assert.deepEqual(x.deviceMemoryGb, { '8': 2, unknown: 1 });
  assert.equal(x.browser.chrome, 2);
  assert.equal(x.browser.firefox, 1);
  assert.equal(x.plan.tts.browser, 2);
  assert.equal(x.plan.tts.server, 1);
  assert.equal(x.plan.tts.reasons.no_webgpu, 1);
  assert.equal(x.plan.stt.reasons.not_isolated, 1);
  assert.equal(x.plan.coachTts.reasons.ok, 2);
});

test('distinct architectures are capped', () => {
  const s = new VoiceCapabilityStats();
  for (let i = 0; i < MAX_ARCHITECTURES + 5; i++) s.add(report({ ...mac, webgpu: { ...mac.webgpu, architecture: `arch-${i}` } }));
  s.add(report(mac)); // nova depois do limite: other
  const a = s.summary().gpuArchitecture;
  assert.equal(Object.keys(a).length, MAX_ARCHITECTURES + 1);
  assert.equal(a.other, 6);
  assert.equal(a['arch-0'], 1);
});

test('summary is a copy', () => {
  const s = new VoiceCapabilityStats();
  s.add(report(mac));
  const x = s.summary();
  x.webgpu.ok = 99;
  x.plan.tts.browser = 99;
  assert.equal(s.summary().webgpu.ok, 1);
  assert.equal(s.summary().plan.tts.browser, 1);
});

test('counts the browser TTS probe in buckets', () => {
  const s = new VoiceCapabilityStats();
  s.add(report(mac));
  s.add({ ...report(mac), ttsProbe: { result: 'ok', loadMs: 1200, firstMs: 640, rtf: 0.13 } });
  s.add({ ...report(mac), ttsProbe: { result: 'bad_audio', loadMs: 70_000, firstMs: null, rtf: null } });
  const t = s.summary().ttsProbe;
  assert.equal(t.reports, 2);
  assert.equal(t.result.ok, 1);
  assert.equal(t.result.bad_audio, 1);
  assert.equal(t.loadMs['<2s'], 1);
  assert.equal(t.loadMs['60s+'], 1);
  assert.equal(t.firstMs['500ms-1s'], 1);
  assert.equal(t.firstMs.unknown, 1);
  assert.equal(t.rtf['0.1-0.2'], 1);
  assert.equal(t.rtf.unknown, 1);
});

test('probe buckets', () => {
  assert.deepEqual([null, 0, 1999, 2000, 14999, 59999, 60000].map(loadMsBucket), ['unknown', '<2s', '<2s', '2-5s', '5-15s', '15-60s', '60s+']);
  assert.deepEqual([null, 499, 500, 2999, 3000].map(firstMsBucket), ['unknown', '<500ms', '500ms-1s', '1-3s', '3s+']);
  assert.deepEqual([null, 0.05, 0.1, 0.25, 0.49, 0.5].map(rtfBucket), ['unknown', '<0.1', '0.1-0.2', '0.2-0.3', '0.3-0.5', '0.5+']);
});
