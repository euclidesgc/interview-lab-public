import { test } from 'node:test';
import assert from 'node:assert/strict';
import { browserFamily, detectVoiceCapabilities, detectWebGpu } from './voiceCapabilities.ts';

const CHROME_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
const SAFARI_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';
const FIREFOX = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0';
const EDGE = `${CHROME_MAC} Edg/158.0.0.0`;

test('browser family from userAgentData brands or the user agent', () => {
  assert.equal(browserFamily({ userAgentData: { brands: [{ brand: 'Not.A/Brand' }, { brand: 'Google Chrome' }] } }), 'chrome');
  assert.equal(browserFamily({ userAgentData: { brands: [{ brand: 'Chromium' }, { brand: 'Microsoft Edge' }] } }), 'edge');
  assert.equal(browserFamily({ userAgentData: { brands: [{ brand: 'Chromium' }, { brand: 'Opera' }] } }), 'opera');
  assert.equal(browserFamily({ userAgent: CHROME_MAC }), 'chrome');
  assert.equal(browserFamily({ userAgent: EDGE }), 'edge');
  assert.equal(browserFamily({ userAgent: SAFARI_MAC }), 'safari');
  assert.equal(browserFamily({ userAgent: FIREFOX }), 'firefox');
  assert.equal(browserFamily({ userAgent: 'curl/8' }), 'other');
  assert.equal(browserFamily(undefined), 'other');
});

test('WebGPU: missing API, null adapter, fallback adapter', async () => {
  assert.deepEqual(await detectWebGpu(undefined), { state: 'unsupported', vendor: null, architecture: null });
  assert.equal((await detectWebGpu({ requestAdapter: async () => null })).state, 'no_adapter');
  assert.equal((await detectWebGpu({ requestAdapter: async () => ({ isFallbackAdapter: true, info: { vendor: 'google' } }) })).state, 'fallback_adapter');
});

test('WebGPU: reads vendor and architecture from adapter.info, normalized', async () => {
  const r = await detectWebGpu({ requestAdapter: async () => ({ info: { vendor: 'apple', architecture: 'Metal 3', description: 'Apple M5' } as never }) });
  assert.deepEqual(r, { state: 'ok', vendor: 'apple', architecture: 'metal-3' });
});

test('WebGPU: falls back to the legacy requestAdapterInfo()', async () => {
  const r = await detectWebGpu({ requestAdapter: async () => ({ requestAdapterInfo: async () => ({ vendor: 'nvidia', architecture: 'ampere' }) }) });
  assert.deepEqual(r, { state: 'ok', vendor: 'nvidia', architecture: 'ampere' });
  const noInfo = await detectWebGpu({ requestAdapter: async () => ({ requestAdapterInfo: async () => Promise.reject(new Error('x')) }) });
  assert.deepEqual(noInfo, { state: 'ok', vendor: null, architecture: null });
});

test('WebGPU: a hanging adapter times out, a throwing one is an error', async () => {
  const t0 = Date.now();
  const r = await detectWebGpu({ requestAdapter: () => new Promise(() => {}) }, 50);
  assert.equal(r.state, 'timeout');
  assert.ok(Date.now() - t0 < 1000);
  assert.equal((await detectWebGpu({ requestAdapter: async () => Promise.reject(new Error('boom')) })).state, 'error');
  assert.equal((await detectWebGpu({ requestAdapter: () => { throw new Error('sync'); } })).state, 'error');
});

test('capabilities: full environment', async () => {
  const c = await detectVoiceCapabilities({
    navigator: {
      gpu: { requestAdapter: async () => ({ info: { vendor: 'apple', architecture: 'metal-3' } }) },
      hardwareConcurrency: 10,
      deviceMemory: 8,
      userAgent: CHROME_MAC,
    },
    crossOriginIsolated: true,
  });
  assert.deepEqual(c, {
    webgpu: { state: 'ok', vendor: 'apple', architecture: 'metal-3' },
    crossOriginIsolated: true,
    cores: 10,
    deviceMemoryGb: 8,
    browser: 'chrome',
  });
});

test('capabilities: empty or odd environment never throws', async () => {
  assert.deepEqual(await detectVoiceCapabilities({}), {
    webgpu: { state: 'unsupported', vendor: null, architecture: null },
    crossOriginIsolated: false,
    cores: null,
    deviceMemoryGb: null,
    browser: 'other',
  });
  const odd = await detectVoiceCapabilities({ navigator: { hardwareConcurrency: 0, deviceMemory: 3, userAgent: SAFARI_MAC } });
  assert.equal(odd.cores, null);
  assert.equal(odd.deviceMemoryGb, null);
  assert.equal(odd.browser, 'safari');
});
