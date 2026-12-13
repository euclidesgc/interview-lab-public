import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSttProbe, parseSttTurnReport, STT_FALLBACK_REASONS, STT_MODELS, STT_PROBE_RESULTS } from '../shared/sttTelemetry.ts';
import {
  STT_LOAD_BUCKETS,
  STT_MS_BUCKETS,
  STT_RTF_BUCKETS,
  STT_THREAD_BUCKETS,
  sttLoadBucket,
  sttMsBucket,
  sttRtfBucket,
  sttThreadBucket,
  SttTelemetryStats,
} from './sttTelemetryStats.ts';

test('bucket edges', () => {
  assert.deepEqual([null, 0, 1, 2, 3, 4, 5, 6, 7, 8, 64].map(sttThreadBucket), ['unknown', '1', '1', '2-3', '2-3', '4-5', '4-5', '6-7', '6-7', '8+', '8+']);
  assert.deepEqual([null, 0, 999, 1000, 4999, 5000, 14999, 15000, 59999, 60000].map(sttLoadBucket), [
    'unknown',
    '<1s',
    '<1s',
    '1-5s',
    '1-5s',
    '5-15s',
    '5-15s',
    '15-60s',
    '15-60s',
    '60s+',
  ]);
  assert.deepEqual([null, 999, 1000, 1999, 2000, 3999, 4000, 7999, 8000, 15999, 16000].map(sttMsBucket), [
    'unknown',
    '<1s',
    '1-2s',
    '1-2s',
    '2-4s',
    '2-4s',
    '4-8s',
    '4-8s',
    '8-16s',
    '8-16s',
    '16s+',
  ]);
  assert.deepEqual([null, 0, 0.249, 0.25, 0.499, 0.5, 0.749, 0.75, 0.999, 1, 1.999, 2].map(sttRtfBucket), [
    'unknown',
    '<0.25',
    '<0.25',
    '0.25-0.5',
    '0.25-0.5',
    '0.5-0.75',
    '0.5-0.75',
    '0.75-1',
    '0.75-1',
    '1-2',
    '1-2',
    '2+',
  ]);
});

test('starts at zero with only closed keys', () => {
  const s = new SttTelemetryStats().summary();
  assert.equal(s.probe.reports, 0);
  assert.deepEqual(Object.keys(s.probe.result), [...STT_PROBE_RESULTS]);
  assert.deepEqual(Object.keys(s.probe.model), [...STT_MODELS, 'none']);
  assert.deepEqual(Object.keys(s.probe.threads), [...STT_THREAD_BUCKETS]);
  assert.deepEqual(Object.keys(s.probe.loadMs), [...STT_LOAD_BUCKETS]);
  assert.deepEqual(Object.keys(s.probe.firstMs), [...STT_MS_BUCKETS]);
  assert.deepEqual(Object.keys(s.probe.rtf), [...STT_MODELS]);
  for (const m of STT_MODELS) assert.deepEqual(Object.keys(s.probe.rtf[m] as object), [...STT_RTF_BUCKETS]);
  assert.deepEqual(Object.keys(s.turns), ['browser', 'fallback', 'model', 'threads', 'ms', 'rtf', 'fallbackReason']);
  assert.deepEqual(Object.keys(s.turns.model), [...STT_MODELS]);
  assert.deepEqual(Object.keys(s.turns.ms), [...STT_MS_BUCKETS]);
  assert.deepEqual(Object.keys(s.turns.rtf), [...STT_RTF_BUCKETS]);
  assert.deepEqual(Object.keys(s.turns.fallbackReason), [...STT_FALLBACK_REASONS]);
  const all = JSON.stringify(s).match(/:\d+/g) ?? [];
  assert.ok(all.every((v) => v === ':0'));
});

test('addProbe counts results, models and buckets', () => {
  const st = new SttTelemetryStats();
  st.addProbe(parseSttProbe({ result: 'ok', model: 'small', threads: 8, loadMs: 12000, firstMs: 2500, rtf: { small: 0.4 } })!);
  st.addProbe(parseSttProbe({ result: 'slow', model: null, threads: 4, loadMs: 700, firstMs: 900, rtf: { small: 2.5, base: 1.2 } })!);
  st.addProbe(parseSttProbe({ result: 'load_failed' })!);
  const p = st.summary().probe;
  assert.equal(p.reports, 3);
  assert.equal(p.result.ok, 1);
  assert.equal(p.result.slow, 1);
  assert.equal(p.result.load_failed, 1);
  assert.deepEqual(p.model, { small: 1, base: 0, none: 2 });
  assert.equal(p.threads['8+'], 1);
  assert.equal(p.threads['4-5'], 1);
  assert.equal(p.threads.unknown, 1);
  assert.equal(p.loadMs['5-15s'], 1);
  assert.equal(p.loadMs['<1s'], 1);
  assert.equal(p.loadMs.unknown, 1);
  assert.equal(p.firstMs['2-4s'], 1);
  assert.equal(p.firstMs['<1s'], 1);
  assert.equal(p.firstMs.unknown, 1);
  // rtf só conta os modelos medidos (sem "unknown" para os não medidos).
  assert.equal(p.rtf.small['0.25-0.5'], 1);
  assert.equal(p.rtf.small['2+'], 1);
  assert.equal(p.rtf.base['1-2'], 1);
  assert.equal(Object.values(p.rtf.small).reduce((a, b) => a + b, 0), 2);
  assert.equal(Object.values(p.rtf.base).reduce((a, b) => a + b, 0), 1);
});

test('addTurn counts browser and fallback turns; rtf only for browser', () => {
  const st = new SttTelemetryStats();
  st.addTurn(parseSttTurnReport({ where: 'browser', model: 'small', threads: 8, ms: 1200, audioS: 3, reason: null }));
  st.addTurn(parseSttTurnReport({ where: 'browser', model: 'base', threads: 4, ms: 500, audioS: 0, reason: null }));
  st.addTurn(parseSttTurnReport({ where: 'fallback', model: 'small', threads: 8, ms: 9000, audioS: 4, reason: 'timeout' }));
  st.addTurn(parseSttTurnReport({ where: 'fallback', model: 'small', threads: 8, ms: 300, audioS: 2, reason: 'empty' }));
  const t = st.summary().turns;
  assert.equal(t.browser, 2);
  assert.equal(t.fallback, 2);
  assert.deepEqual(t.model, { small: 3, base: 1 });
  assert.equal(t.threads['8+'], 3);
  assert.equal(t.threads['4-5'], 1);
  assert.equal(t.ms['1-2s'], 1);
  assert.equal(t.ms['<1s'], 2);
  assert.equal(t.ms['8-16s'], 1);
  assert.equal(t.rtf['0.25-0.5'], 1, '1.2 s / 3 s');
  assert.equal(t.rtf.unknown, 1, 'audioS 0');
  assert.equal(Object.values(t.rtf).reduce((a, b) => a + b, 0), 2, 'só as do navegador');
  assert.equal(t.fallbackReason.timeout, 1);
  assert.equal(t.fallbackReason.empty, 1);
  assert.equal(Object.values(t.fallbackReason).reduce((a, b) => a + b, 0), 2);
});

test('summary is a copy', () => {
  const st = new SttTelemetryStats();
  st.addTurn(parseSttTurnReport({ where: 'browser', model: 'small', threads: 8, ms: 1200, audioS: 3, reason: null }));
  st.addProbe(parseSttProbe({ result: 'ok', model: 'small', threads: 8, rtf: { small: 0.4 } })!);
  const a = st.summary();
  a.turns.browser = 99;
  a.turns.model.small = 99;
  a.turns.rtf['0.25-0.5'] = 99;
  a.probe.result.ok = 99;
  a.probe.model.small = 99;
  (a.probe.rtf.small as Record<string, number>)['0.25-0.5'] = 99;
  const b = st.summary();
  assert.equal(b.turns.browser, 1);
  assert.equal(b.turns.model.small, 1);
  assert.equal(b.turns.rtf['0.25-0.5'], 1);
  assert.equal(b.probe.result.ok, 1);
  assert.equal(b.probe.model.small, 1);
  assert.equal((b.probe.rtf.small as Record<string, number>)['0.25-0.5'], 1);
});
