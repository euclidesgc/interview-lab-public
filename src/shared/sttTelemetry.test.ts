import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSttProbe, parseSttTurnReport } from './sttTelemetry.ts';
import { decideVoicePlacement, parseCapabilitiesReport, type VoiceCapabilities } from './voiceCapabilities.ts';

test('parseSttProbe: a valid probe round-trips, rounded, without unknown fields', () => {
  const p = parseSttProbe({ result: 'ok', model: 'small', threads: 7.6, loadMs: 1234.6, firstMs: 2400.2, rtf: { small: 0.12345, base: null, tiny: 3 }, text: 'x' });
  assert.deepEqual(p, { result: 'ok', model: 'small', threads: 8, loadMs: 1235, firstMs: 2400, rtf: { small: 0.123, base: null } });
});

test('parseSttProbe: optional fields may be null or missing', () => {
  assert.equal(parseSttProbe(undefined), undefined);
  assert.equal(parseSttProbe(null), undefined);
  assert.deepEqual(parseSttProbe({ result: 'load_failed' }), { result: 'load_failed', model: null, threads: null, loadMs: null, firstMs: null, rtf: { small: null, base: null } });
  assert.deepEqual(parseSttProbe({ result: 'slow', model: null, threads: null, loadMs: null, firstMs: null, rtf: null }), {
    result: 'slow',
    model: null,
    threads: null,
    loadMs: null,
    firstMs: null,
    rtf: { small: null, base: null },
  });
  assert.deepEqual(parseSttProbe({ result: 'slow', threads: 4, rtf: { small: 1.5, base: 1.2 } })?.rtf, { small: 1.5, base: 1.2 });
});

test('parseSttProbe rejects bad values', () => {
  const bad: unknown[] = [
    'ok',
    [],
    { result: 'great' },
    { result: 'ok', model: 'large' },
    { result: 'ok', threads: 0 },
    { result: 'ok', threads: 0.4 }, // arredonda para 0
    { result: 'ok', threads: -1 },
    { result: 'ok', threads: 65 },
    { result: 'ok', threads: '8' },
    { result: 'ok', loadMs: Number.NaN },
    { result: 'ok', loadMs: -1 },
    { result: 'ok', loadMs: 600_001 },
    { result: 'ok', firstMs: Number.POSITIVE_INFINITY },
    { result: 'ok', rtf: 0.5 },
    { result: 'ok', rtf: [0.5] },
    { result: 'ok', rtf: { small: -0.1 } },
    { result: 'ok', rtf: { base: 1001 } },
    { result: 'ok', rtf: { small: '0.5' } },
  ];
  for (const v of bad) assert.throws(() => parseSttProbe(v), Error, JSON.stringify(v));
});

const turn = { where: 'browser', model: 'base', threads: 8, ms: 1200.4, audioS: 3.21234, reason: null };

test('parseSttTurnReport: browser without reason, fallback with a valid reason', () => {
  assert.deepEqual(parseSttTurnReport({ ...turn, extra: 'x' }), { where: 'browser', model: 'base', threads: 8, ms: 1200, audioS: 3.212, reason: null });
  assert.equal(parseSttTurnReport({ ...turn, reason: undefined }).reason, null);
  assert.deepEqual(parseSttTurnReport({ ...turn, ms: 0, audioS: 0 }), { where: 'browser', model: 'base', threads: 8, ms: 0, audioS: 0, reason: null });
  for (const reason of ['error', 'timeout', 'empty', 'busy', 'prompt']) {
    assert.equal(parseSttTurnReport({ ...turn, where: 'fallback', model: 'small', reason }).reason, reason);
  }
});

test('parseSttTurnReport rejects bad bodies', () => {
  const bad: unknown[] = [
    null,
    'x',
    [],
    { ...turn, where: 'server' },
    { ...turn, where: 'fallback', reason: null },
    { ...turn, where: 'fallback', reason: 'nope' },
    { ...turn, reason: 'timeout' },
    { ...turn, model: 'large' },
    { ...turn, model: undefined },
    { ...turn, threads: 0 },
    { ...turn, threads: null },
    { ...turn, threads: 65 },
    { ...turn, ms: null },
    { ...turn, ms: -1 },
    { ...turn, ms: 600_001 },
    { ...turn, ms: Number.NaN },
    { ...turn, audioS: null },
    { ...turn, audioS: 601 },
    { ...turn, audioS: '3' },
  ];
  for (const v of bad) assert.throws(() => parseSttTurnReport(v), Error, JSON.stringify(v));
});

const caps: VoiceCapabilities = {
  webgpu: { state: 'ok', vendor: 'apple', architecture: 'metal-3' },
  crossOriginIsolated: true,
  cores: 8,
  deviceMemoryGb: 8,
  browser: 'chrome',
};
const validBody = () => ({ capabilities: caps, plan: decideVoicePlacement(caps) });

test('parseCapabilitiesReport keeps a valid sttProbe and rejects an invalid one', () => {
  const r = parseCapabilitiesReport({ ...validBody(), sttProbe: { result: 'ok', model: 'small', threads: 8, loadMs: 900.4, firstMs: 3000, rtf: { small: 0.4567 } } });
  assert.deepEqual(r.sttProbe, { result: 'ok', model: 'small', threads: 8, loadMs: 900, firstMs: 3000, rtf: { small: 0.457, base: null } });
  assert.equal('sttProbe' in parseCapabilitiesReport(validBody()), false);
  assert.equal('sttProbe' in parseCapabilitiesReport({ ...validBody(), sttProbe: null }), false);
  for (const sttProbe of [{ result: 'nope' }, { result: 'ok', threads: 0 }, { result: 'ok', model: 'tiny' }, 'ok']) {
    assert.throws(() => parseCapabilitiesReport({ ...validBody(), sttProbe }), /sttProbe/, JSON.stringify(sttProbe));
  }
});
