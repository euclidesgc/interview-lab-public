// POST /api/voice/capabilities: login, validação e limite do corpo, e as contagens no /api/health
// (só valores fechados: nenhum texto do navegador chega ao health). Usa o servidor principal do e2e,
// então confere diferenças antes/depois, não valores absolutos.

import assert from 'node:assert/strict';
import { buildSttPrompt } from '../../shared/sttPrompt.ts';

const MARK = 'zz-marker-do-teste';

const caps = (over = {}) => ({
  webgpu: { state: 'ok', vendor: 'apple', architecture: 'metal-3' },
  crossOriginIsolated: true,
  cores: 10,
  deviceMemoryGb: 8,
  browser: 'chrome',
  ...over,
});
const plan = {
  tts: { where: 'browser', reason: 'ok' },
  coachTts: { where: 'browser', reason: 'ok' },
  stt: { where: 'browser', reason: 'ok' },
};

export async function voiceCapabilitiesTests(ctx) {
  const { base, api, test } = ctx;
  const health = async () => (await (await fetch(`${base}/api/health`)).json()).voiceCapabilities;
  const post = (body, token = 'dev') => api('POST', '/api/voice/capabilities', body, token);

  await test('capabilities: sem login 401, corpo inválido 400, grande demais 413', async () => {
    const h0 = await health();
    assert.equal((await post({ capabilities: caps(), plan }, null)).status, 401);
    for (const body of [
      {},
      { capabilities: caps(), plan: { ...plan, stt: { where: 'cloud', reason: 'ok' } } },
      { capabilities: caps({ browser: MARK }), plan },
      { capabilities: caps({ webgpu: { state: 'ok', vendor: MARK } }), plan },
      { capabilities: caps({ webgpu: { state: 'ok', architecture: 'Not A Label' } }), plan },
      { capabilities: caps({ cores: '8' }), plan },
      { capabilities: caps({ deviceMemoryGb: 3 }), plan },
      { capabilities: caps(), plan, ttsProbe: { result: MARK } },
      { capabilities: caps(), plan, ttsProbe: { result: 'ok', rtf: -1 } },
    ]) {
      const r = await post(body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.ok(!JSON.stringify(r.json).includes(MARK), 'erro não ecoa o corpo');
    }
    const big = await fetch(`${base}/api/voice/capabilities`, {
      method: 'POST',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ capabilities: caps(), plan, pad: 'x'.repeat(4096) }),
    });
    assert.equal(big.status, 413);
    assert.equal((await health()).reports, h0.reports, 'nada inválido foi contado');
  });

  await test('capabilities: relatos válidos aparecem como contagens no /api/health, sem texto livre', async () => {
    const h0 = await health();
    const ok = await post({
      capabilities: { ...caps(), userAgent: MARK, extra: MARK },
      plan,
      note: MARK,
      ttsProbe: { result: 'ok', loadMs: 1300, firstMs: 640, rtf: 0.13, text: MARK },
    });
    assert.equal(ok.status, 204);
    const weak = caps({
      webgpu: { state: 'unsupported', vendor: null, architecture: null },
      crossOriginIsolated: false,
      cores: 2,
      deviceMemoryGb: null,
      browser: 'firefox',
    });
    const weakPlan = {
      tts: { where: 'server', reason: 'no_webgpu' },
      coachTts: { where: 'server', reason: 'no_webgpu' },
      stt: { where: 'server', reason: 'not_isolated' },
    };
    assert.equal((await post({ capabilities: weak, plan: weakPlan })).status, 204);
    const h1 = await health();
    const d = (f) => f(h1) - f(h0);
    assert.equal(d((h) => h.reports), 2);
    assert.equal(d((h) => h.webgpu.ok), 1);
    assert.equal(d((h) => h.webgpu.unsupported), 1);
    assert.equal(d((h) => h.gpuVendor.apple), 1);
    assert.equal(d((h) => h.gpuArchitecture['metal-3'] ?? 0), 1);
    assert.equal(d((h) => h.crossOriginIsolated.yes), 1);
    assert.equal(d((h) => h.crossOriginIsolated.no), 1);
    assert.equal(d((h) => h.cores['8-11']), 1);
    assert.equal(d((h) => h.cores['1-2']), 1);
    assert.equal(d((h) => h.deviceMemoryGb['8'] ?? 0), 1);
    assert.equal(d((h) => h.deviceMemoryGb.unknown ?? 0), 1);
    assert.equal(d((h) => h.browser.chrome), 1);
    assert.equal(d((h) => h.browser.firefox), 1);
    assert.equal(d((h) => h.plan.tts.browser), 1);
    assert.equal(d((h) => h.plan.tts.server), 1);
    assert.equal(d((h) => h.plan.tts.reasons.no_webgpu), 1);
    assert.equal(d((h) => h.plan.stt.reasons.not_isolated), 1);
    assert.equal(d((h) => h.ttsProbe.reports), 1, 'só o relato com o teste da fala no navegador');
    assert.equal(d((h) => h.ttsProbe.result.ok), 1);
    assert.equal(d((h) => h.ttsProbe.loadMs['<2s']), 1);
    assert.equal(d((h) => h.ttsProbe.firstMs['500ms-1s']), 1);
    assert.equal(d((h) => h.ttsProbe.rtf['0.1-0.2']), 1);
    const raw = await (await fetch(`${base}/api/health`)).text();
    assert.ok(!raw.includes(MARK), 'nenhum texto do navegador no health');
  });

  // Transcrição no navegador: prompt da fala, telemetria por fala e o teste do aquecimento no health.
  const sttHealth = async () => (await (await fetch(`${base}/api/health`)).json()).sttBrowser;

  await test('stt-prompt: sem login 401; sem sessão, só a dica bilíngue e a janela do encoder', async () => {
    assert.equal((await api('GET', '/api/voice/stt-prompt?sessionId=nao-existe', undefined, null)).status, 401);
    const r = await api('GET', '/api/voice/stt-prompt?sessionId=nao-existe');
    assert.equal(r.status, 200);
    assert.equal(r.json.prompt, buildSttPrompt(null));
    assert.ok(r.json.prompt.startsWith('Job interview in English.'));
    assert.equal(typeof r.json.audioCtx, 'number');
  });

  await test('stt-turn: válido 204 e contado no health; inválido 400; grande demais 413', async () => {
    const h0 = await sttHealth();
    const turn = { where: 'browser', model: 'small', threads: 8, ms: 1200, audioS: 3, reason: null };
    assert.equal((await api('POST', '/api/voice/stt-turn', turn, null)).status, 401);
    assert.equal((await api('POST', '/api/voice/stt-turn', { ...turn, text: MARK })).status, 204);
    const fb = { where: 'fallback', model: 'small', threads: 8, ms: 9000, audioS: 4, reason: 'timeout' };
    assert.equal((await api('POST', '/api/voice/stt-turn', fb)).status, 204);
    for (const body of [{}, { ...turn, where: MARK }, { ...turn, model: 'large' }, { ...turn, threads: 0 }, { ...fb, reason: null }, { ...turn, reason: 'timeout' }]) {
      const r = await api('POST', '/api/voice/stt-turn', body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.ok(!JSON.stringify(r.json).includes(MARK), 'erro não ecoa o corpo');
    }
    const big = await fetch(`${base}/api/voice/stt-turn`, {
      method: 'POST',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...turn, pad: 'x'.repeat(4096) }),
    });
    assert.equal(big.status, 413);
    const h1 = await sttHealth();
    const d = (f) => f(h1) - f(h0);
    assert.equal(d((h) => h.turns.browser), 1);
    assert.equal(d((h) => h.turns.fallback), 1);
    assert.equal(d((h) => h.turns.model.small), 2);
    assert.equal(d((h) => h.turns.threads['8+']), 2);
    assert.equal(d((h) => h.turns.ms['1-2s']), 1);
    assert.equal(d((h) => h.turns.ms['8-16s']), 1);
    assert.equal(d((h) => h.turns.rtf['0.25-0.5']), 1);
    assert.equal(d((h) => h.turns.fallbackReason.timeout), 1);
    assert.ok(!(await (await fetch(`${base}/api/health`)).text()).includes(MARK), 'nenhum texto do navegador no health');
  });

  await test('capabilities com sttProbe: contado em sttBrowser.probe; sttProbe inválido 400', async () => {
    const h0 = await sttHealth();
    const r = await post({ capabilities: caps(), plan, sttProbe: { result: 'ok', model: 'small', threads: 8, loadMs: 12000, firstMs: 2500, rtf: { small: 0.4 }, note: MARK } });
    assert.equal(r.status, 204);
    assert.equal((await post({ capabilities: caps(), plan, sttProbe: { result: MARK } })).status, 400);
    assert.equal((await post({ capabilities: caps(), plan, sttProbe: { result: 'ok', threads: 0 } })).status, 400);
    const h1 = await sttHealth();
    const d = (f) => f(h1) - f(h0);
    assert.equal(d((h) => h.probe.reports), 1);
    assert.equal(d((h) => h.probe.result.ok), 1);
    assert.equal(d((h) => h.probe.model.small), 1);
    assert.equal(d((h) => h.probe.threads['8+']), 1);
    assert.equal(d((h) => h.probe.loadMs['5-15s']), 1);
    assert.equal(d((h) => h.probe.firstMs['2-4s']), 1);
    assert.equal(d((h) => h.probe.rtf.small['0.25-0.5']), 1);
    assert.equal(d((h) => h.turns.browser + h.turns.fallback), 0);
  });
}
