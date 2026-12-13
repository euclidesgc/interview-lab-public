import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decideVoicePlacement,
  normalizeGpuVendor,
  normalizeLabel,
  parseCapabilitiesReport,
  type VoiceCapabilities,
} from './voiceCapabilities.ts';

function caps(over: Partial<VoiceCapabilities> = {}, gpu: Partial<VoiceCapabilities['webgpu']> = {}): VoiceCapabilities {
  return {
    webgpu: { state: 'ok', vendor: 'apple', architecture: 'metal-3', ...gpu },
    crossOriginIsolated: true,
    cores: 8,
    deviceMemoryGb: 8,
    browser: 'chrome',
    ...over,
  };
}

test('decision: WebGPU + isolation + 8 cores puts everything in the browser', () => {
  const p = decideVoicePlacement(caps());
  assert.deepEqual(p, {
    tts: { where: 'browser', reason: 'ok' },
    coachTts: { where: 'browser', reason: 'ok' },
    stt: { where: 'browser', reason: 'ok' },
  });
});

test('decision: speech needs a real WebGPU adapter', () => {
  for (const state of ['unsupported', 'no_adapter', 'fallback_adapter', 'timeout', 'error'] as const) {
    const p = decideVoicePlacement(caps({}, { state }));
    assert.deepEqual(p.tts, { where: 'server', reason: 'no_webgpu' }, state);
    assert.deepEqual(p.coachTts, { where: 'server', reason: 'no_webgpu' }, state);
    assert.equal(p.stt.where, 'browser', 'stt does not depend on WebGPU');
  }
});

test('decision: transcription needs isolation and at least 4 cores', () => {
  assert.deepEqual(decideVoicePlacement(caps({ crossOriginIsolated: false })).stt, { where: 'server', reason: 'not_isolated' });
  assert.deepEqual(decideVoicePlacement(caps({ cores: 2 })).stt, { where: 'server', reason: 'few_cores' });
  assert.deepEqual(decideVoicePlacement(caps({ cores: null })).stt, { where: 'server', reason: 'few_cores' });
  assert.deepEqual(decideVoicePlacement(caps({ cores: 4 })).stt, { where: 'browser', reason: 'ok' });
  // sem isolamento, o motivo é o isolamento mesmo com poucos núcleos
  assert.equal(decideVoicePlacement(caps({ crossOriginIsolated: false, cores: 2 })).stt.reason, 'not_isolated');
});

test('decision: probes send an eligible piece back to the server when slow or failed', () => {
  const p = decideVoicePlacement(caps(), { tts: { ok: true, rtf: 0.13 }, coachTts: { ok: false }, stt: { ok: true, rtf: 1.4 } });
  assert.deepEqual(p.tts, { where: 'browser', reason: 'ok' });
  assert.deepEqual(p.coachTts, { where: 'server', reason: 'probe_failed' });
  assert.deepEqual(p.stt, { where: 'server', reason: 'probe_slow' });
  assert.deepEqual(decideVoicePlacement(caps(), { tts: { ok: true } }).tts, { where: 'server', reason: 'probe_slow' }, 'ok without rtf is not trusted');
  // uma peça já no servidor mantém o motivo original
  assert.deepEqual(decideVoicePlacement(caps({}, { state: 'unsupported' }), { tts: { ok: true, rtf: 0.1 } }).tts, { where: 'server', reason: 'no_webgpu' });
});

test('labels and GPU vendors are normalized to closed values', () => {
  assert.equal(normalizeLabel('Metal 3'), 'metal-3');
  assert.equal(normalizeLabel('  '), null);
  assert.equal(normalizeLabel(42), null);
  assert.equal(normalizeLabel('x'.repeat(100))?.length, 24);
  assert.equal(normalizeGpuVendor('apple'), 'apple');
  assert.equal(normalizeGpuVendor('NVIDIA Corporation'), 'nvidia');
  assert.equal(normalizeGpuVendor('Intel'), 'intel');
  assert.equal(normalizeGpuVendor('ATI Technologies Inc.'), 'amd');
  assert.equal(normalizeGpuVendor('Some Corporation'), 'other');
  assert.equal(normalizeGpuVendor(''), null);
  assert.equal(normalizeGpuVendor(undefined), null);
});

const validBody = () => ({ capabilities: caps(), plan: decideVoicePlacement(caps()) });

test('report: a valid body round-trips and unknown keys are dropped', () => {
  const body = { ...validBody(), userAgent: 'secret', capabilities: { ...caps(), extra: 'x', webgpu: { ...caps().webgpu, description: 'y' } } };
  const r = parseCapabilitiesReport(body);
  assert.deepEqual(r, validBody());
  assert.ok(!JSON.stringify(r).includes('secret'));
  assert.ok(!('extra' in r.capabilities));
  assert.ok(!('description' in r.capabilities.webgpu));
});

test('report: optional fields may be missing or null', () => {
  const b = validBody() as unknown as { capabilities: Record<string, unknown> };
  delete b.capabilities.cores;
  b.capabilities.deviceMemoryGb = null;
  b.capabilities.webgpu = { state: 'unsupported' };
  const r = parseCapabilitiesReport(b);
  assert.equal(r.capabilities.cores, null);
  assert.equal(r.capabilities.deviceMemoryGb, null);
  assert.deepEqual(r.capabilities.webgpu, { state: 'unsupported', vendor: null, architecture: null });
});

test('report: wrong types and free text are rejected', () => {
  const cases: [string, (b: any) => void][] = [
    ['state', (b) => (b.capabilities.webgpu.state = 'great')],
    ['vendor', (b) => (b.capabilities.webgpu.vendor = 'ACME GPU')],
    ['architecture', (b) => (b.capabilities.webgpu.architecture = 'Has Spaces')],
    ['architecture length', (b) => (b.capabilities.webgpu.architecture = 'a'.repeat(25))],
    ['isolated', (b) => (b.capabilities.crossOriginIsolated = 'yes')],
    ['cores', (b) => (b.capabilities.cores = 2.5)],
    ['cores negative', (b) => (b.capabilities.cores = 0)],
    ['memory', (b) => (b.capabilities.deviceMemoryGb = 3)],
    ['browser', (b) => (b.capabilities.browser = 'netscape')],
    ['plan where', (b) => (b.plan.tts.where = 'cloud')],
    ['plan reason', (b) => (b.plan.stt.reason = 'because')],
    ['plan missing piece', (b) => delete b.plan.coachTts],
    ['no capabilities', (b) => delete b.capabilities],
  ];
  for (const [name, mutate] of cases) {
    const b = structuredClone(validBody());
    mutate(b);
    assert.throws(() => parseCapabilitiesReport(b), Error, name);
  }
  assert.throws(() => parseCapabilitiesReport(null));
  assert.throws(() => parseCapabilitiesReport([]));
});

test('report: ttsProbe is optional, validated and rounded', () => {
  const ttsProbe = { result: 'ok', loadMs: 1234.6, firstMs: 2400, rtf: 0.13, extra: 'x' };
  const r = parseCapabilitiesReport({ ...validBody(), ttsProbe });
  assert.deepEqual(r.ttsProbe, { result: 'ok', loadMs: 1235, firstMs: 2400, rtf: 0.13 });
  assert.equal(parseCapabilitiesReport({ ...validBody(), ttsProbe: null }).ttsProbe, undefined);
  assert.deepEqual(parseCapabilitiesReport({ ...validBody(), ttsProbe: { result: 'load_failed' } }).ttsProbe, {
    result: 'load_failed',
    loadMs: null,
    firstMs: null,
    rtf: null,
  });
  const bad: unknown[] = [
    'ok',
    { result: 'great' },
    { result: 'ok', loadMs: -1 },
    { result: 'ok', loadMs: '10' },
    { result: 'ok', firstMs: Number.POSITIVE_INFINITY },
    { result: 'ok', loadMs: 4_000_000 },
    { result: 'ok', rtf: -0.1 },
    { result: 'ok', rtf: 5000 },
  ];
  for (const t of bad) assert.throws(() => parseCapabilitiesReport({ ...validBody(), ttsProbe: t }), Error, JSON.stringify(t));
});
