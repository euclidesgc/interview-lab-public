import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeWav16 } from '../core/voice/wav.ts';
import { passesAfterDetection, pickTranscript, transcriptScore, type SttCandidate } from './sttLanguage.ts';
import {
  decideTranscript,
  isSilentClip,
  languageCode,
  normalizeTranscript,
  quantizeLikeWav16,
  STT_SAMPLE_RATE,
  toInt16,
  type SttDecodeResult,
} from './sttTranscript.ts';

test('normalizeTranscript strips Whisper artifacts and caption hallucinations', () => {
  assert.equal(normalizeTranscript(' [BLANK_AUDIO] I work as a  backend\ndeveloper. '), 'I work as a backend developer.');
  assert.equal(normalizeTranscript('(silence) Hello. (Music) *risos* ♪♫ Bye.'), 'Hello. Bye.');
  assert.equal(normalizeTranscript('Sure. Thanks for watching! Subtitles by the Amara.org community'), 'Sure.');
  assert.equal(normalizeTranscript('Obrigado por assistir. Inscreva-se no canal.'), '');
  // "Thank you." é uma resposta possível e fica.
  assert.equal(normalizeTranscript('Thank you.'), 'Thank you.');
  // Parênteses comuns ficam.
  assert.equal(normalizeTranscript('I used Go (golang) a lot.'), 'I used Go (golang) a lot.');
});

test('normalizeTranscript: only punctuation or artifacts means nothing was said', () => {
  for (const raw of ['', '   ', '.', '...', ' - ', '[BLANK_AUDIO]', '(silence) .', '♪ ... ♪']) assert.equal(normalizeTranscript(raw), '', JSON.stringify(raw));
  assert.equal(normalizeTranscript('42.'), '42.');
});

test('languageCode maps whisper-server names to ISO codes', () => {
  assert.equal(languageCode({ language: 'english' }), 'en');
  assert.equal(languageCode({ language: 'Portuguese' }), 'pt');
  assert.equal(languageCode({ language: 'german' }), 'de');
  assert.equal(languageCode({ language: 'pt' }), 'pt');
  assert.equal(languageCode({ language: 'en' }), 'en');
  assert.equal(languageCode({ language: 'klingon' }), 'klingon');
  assert.equal(languageCode({ detected_language: 'english', language: 'portuguese' }), 'en');
  assert.equal(languageCode({}), null);
  assert.equal(languageCode({ language: '' }), null);
});

const tone = (n: number, amp: number) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin(i / 5));

test('isSilentClip: short clips and low RMS are not speech', () => {
  const minLen = 0.25 * STT_SAMPLE_RATE; // 4000 amostras
  assert.equal(isSilentClip(tone(minLen - 1, 0.5)), true, 'curto demais');
  assert.equal(isSilentClip(tone(minLen, 0.5)), false, 'no limite já é fala');
  assert.equal(isSilentClip(new Float32Array(STT_SAMPLE_RATE)), true, 'zeros');
  // tom de amplitude A tem RMS ~ A/√2
  assert.equal(isSilentClip(tone(STT_SAMPLE_RATE, 0.002)), true, 'RMS ~0.0014');
  assert.equal(isSilentClip(tone(STT_SAMPLE_RATE, 0.02)), false, 'RMS ~0.014');
  assert.equal(isSilentClip(new Float32Array(0)), true);
  // outra taxa de amostragem muda o mínimo de amostras
  assert.equal(isSilentClip(tone(2000, 0.5), 8000), false);
});

test('toInt16 / quantizeLikeWav16 match the WAV the server sends (encodeWav16)', () => {
  assert.equal(toInt16(1), 0x7fff);
  assert.equal(toInt16(-1), -0x8000);
  assert.equal(toInt16(2), 0x7fff);
  assert.equal(toInt16(-2), -0x8000);
  assert.equal(toInt16(Number.NaN), 0);
  assert.equal(toInt16(0.5), Math.round(0.5 * 0x7fff));
  assert.equal(toInt16(-0.5), -0x4000);

  const pcm = Float32Array.from([0, 1, -1, 2, -2, Number.NaN, 0.5, -0.5, 0.123456, -0.987654, 1e-6, -1e-6, 0.99999]);
  const wav = encodeWav16(pcm, STT_SAMPLE_RATE);
  const fromWav = Float32Array.from({ length: pcm.length }, (_, i) => wav.readInt16LE(44 + i * 2) / 32768);
  const q = quantizeLikeWav16(pcm);
  assert.equal(q.length, pcm.length);
  // `+ 0` iguala -0 e 0: toInt16(-1e-6) dá -0, que o WAV grava como 0 (o mesmo valor para o Whisper).
  assert.deepEqual(Array.from(q, (v) => v + 0), Array.from(fromWav));
  for (let i = 0; i < pcm.length; i++) assert.equal(wav.readInt16LE(44 + i * 2), toInt16(pcm[i]) + 0, `amostra ${i}`);
  // Um sinal longo e aleatório também bate.
  const noise = Float32Array.from({ length: 5000 }, (_, i) => Math.sin(i * 12.9898) * 1.2);
  const w2 = encodeWav16(noise, STT_SAMPLE_RATE);
  const q2 = quantizeLikeWav16(noise);
  for (let i = 0; i < noise.length; i++) assert.equal(q2[i] + 0, Math.fround(w2.readInt16LE(44 + i * 2) / 32768));
});

/** Resultado do whisper-server para um idioma: texto, nome do idioma e um segmento com a confiança. */
function result(text: string, language: string, logprob: number, dur = 2): SttDecodeResult {
  return { text, language, segments: [{ start: 0, end: dur, avg_logprob: logprob }] };
}

function fakeDecoder(byLanguage: Record<string, SttDecodeResult>) {
  const calls: string[] = [];
  const decode = async (language: string) => {
    calls.push(language);
    const r = byLanguage[language];
    if (!r) throw new Error(`decode inesperado: ${language}`);
    return r;
  };
  return { calls, decode };
}

test('decideTranscript: English detected → one pass', async () => {
  const d = fakeDecoder({ auto: result(' [BLANK_AUDIO] Hello Sarah.', 'english', -0.3) });
  assert.deepEqual(await decideTranscript(d.decode), { text: 'Hello Sarah.', language: 'en', passes: 1 });
  assert.deepEqual(d.calls, ['auto']);
});

test('decideTranscript: Portuguese detected → decodes en too and keeps the more confident one', async () => {
  // Inglês com sotaque detectado como pt: a versão "pt" é uma tradução (baixa confiança).
  const accent = fakeDecoder({
    auto: result('Olá Sarah, meu nome é Euclides.', 'portuguese', -0.9),
    en: result('Hello Sarah, my name is Euclides.', 'english', -0.25),
  });
  assert.deepEqual(await decideTranscript(accent.decode), { text: 'Hello Sarah, my name is Euclides.', language: 'en', passes: 2 });
  assert.deepEqual(accent.calls, ['auto', 'en']);

  // Português de verdade: a versão "en" é a tradução.
  const real = fakeDecoder({
    auto: result('Eu não sei como falar notice period.', 'portuguese', -0.2),
    en: result("I don't know how to say notice period.", 'english', -0.8),
  });
  assert.deepEqual(await decideTranscript(real.decode), { text: 'Eu não sei como falar notice period.', language: 'pt', passes: 2 });
});

test('decideTranscript: confidence is weighted by segment duration', async () => {
  const d = fakeDecoder({
    auto: { text: 'Bom dia.', language: 'portuguese', segments: [{ start: 0, end: 1, avg_logprob: -0.1 }, { start: 1, end: 5, avg_logprob: -1.0 }] }, // -0.82
    en: { text: 'Good morning.', language: 'english', segments: [{ start: 0, end: 4, avg_logprob: -0.5 }, { start: 4, end: 5, avg_logprob: -0.9 }] }, // -0.58
  });
  assert.equal((await decideTranscript(d.decode)).language, 'en');
});

test('decideTranscript: other language (full name) → decodes en and pt (3 passes)', async () => {
  const d = fakeDecoder({
    auto: result('Guten Morgen.', 'german', -0.4),
    en: result('Good morning.', 'english', -0.5),
    pt: result('Bom dia.', 'portuguese', -0.7),
  });
  assert.deepEqual(await decideTranscript(d.decode), { text: 'Good morning.', language: 'en', passes: 3 });
  assert.deepEqual(d.calls, ['auto', 'en', 'pt']);
  // Nenhum idioma detectado: também 3 passadas, e o alemão da 1ª nunca é candidato.
  const none = fakeDecoder({ auto: { text: 'Hm.' }, en: result('Yes.', 'english', -0.9), pt: result('Sim.', 'portuguese', -0.3) });
  assert.deepEqual(await decideTranscript(none.decode), { text: 'Sim.', language: 'pt', passes: 3 });
});

test('decideTranscript: identical texts keep the detected language', async () => {
  const d = fakeDecoder({
    auto: result('Kubernetes, Docker, Terraform.', 'portuguese', -0.6),
    en: result('Kubernetes, Docker, Terraform', 'english', -0.2),
  });
  assert.deepEqual(await decideTranscript(d.decode), { text: 'Kubernetes, Docker, Terraform.', language: 'pt', passes: 2 });
});

test('decideTranscript: no segments scores -Infinity and loses', async () => {
  const d = fakeDecoder({ auto: { text: 'Talvez.', language: 'portuguese' }, en: result('Maybe.', 'english', -1.5) });
  assert.deepEqual(await decideTranscript(d.decode), { text: 'Maybe.', language: 'en', passes: 2 });
});

/**
 * A lógica que estava em src/core/voice/whisper.ts antes da mudança (copiada do diff), para conferir que
 * decideTranscript faz exatamente o mesmo. `secondPass` = o antigo `if (more.length) this.secondPasses++`.
 */
async function legacyDecide(post: (language: string) => Promise<SttDecodeResult>) {
  const LANGUAGE_CODES: Record<string, string> = {
    english: 'en',
    portuguese: 'pt',
    spanish: 'es',
    galician: 'gl',
    italian: 'it',
    french: 'fr',
    german: 'de',
    catalan: 'ca',
  };
  const CAPTION_HALLUCINATION =
    /amara\.org|thanks for watching|thank you for watching|subtitles? by|legendas? (?:pela|por)|obrigad[oa] por assistir|inscreva-se/i;
  function oldNormalize(raw: string): string {
    let t = raw
      .replace(/\[[^\]]*\]/g, ' ')
      .replace(/\((?:\s*(?:silence|silêncio|music|música|musica|applause|aplausos|risos|laughs?|laughter|noise|ruído|inaudible|inaudível|blank_audio)\s*)\)/gi, ' ')
      .replace(/\*[^*]{0,40}\*/g, ' ')
      .replace(/[♪♫]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .split(/(?<=[.!?])\s+/)
      .filter((s) => !CAPTION_HALLUCINATION.test(s))
      .join(' ');
    if (!/[\p{L}\p{N}]/u.test(t)) t = '';
    return t;
  }
  function oldLanguageCode(r: SttDecodeResult): string | null {
    const name = (r.detected_language ?? r.language ?? '').toLowerCase();
    if (!name) return null;
    if (name.length <= 3) return name;
    return LANGUAGE_CODES[name] ?? name;
  }
  const first = await post('auto');
  const detected = oldLanguageCode(first);
  const candidate = (language: string, r: SttDecodeResult): SttCandidate => ({
    language,
    text: oldNormalize(r.text ?? ''),
    score: transcriptScore(r.segments),
  });
  const candidates: SttCandidate[] = detected === 'en' || detected === 'pt' ? [candidate(detected, first)] : [];
  const more = passesAfterDetection(detected);
  for (const language of more) candidates.push(candidate(language, await post(language)));
  const best = pickTranscript(candidates, detected);
  return { text: best.text, language: best.language, secondPass: more.length > 0 };
}

test('decideTranscript reproduces the logic previously in whisper.ts', async () => {
  const autos: SttDecodeResult[] = [
    result('Hello. [BLANK_AUDIO]', 'english', -0.3),
    result('Olá, tudo bem?', 'portuguese', -0.4),
    result('Olá, tudo bem?', 'portuguese', -0.1),
    result('Same words.', 'portuguese', -0.9),
    result('Hola.', 'spanish', -0.2),
    result('Guten Tag.', 'german', -0.2),
    result('Ciao.', 'it', -0.2),
    { text: '...', segments: [] },
    { text: 'Thanks for watching!', detected_language: 'english', segments: [{ start: 0, end: 1, avg_logprob: null }] },
    { text: 'Hi.', language: 'EN', segments: [{ start: 0, end: 0, avg_logprob: -0.2 }] },
  ];
  const others: SttDecodeResult[][] = [
    [result('Hello, all good?', 'english', -0.5), result('Olá.', 'portuguese', -0.6)],
    [result('Same words', 'english', -0.2), result('Same words!', 'portuguese', -0.2)],
    [{ text: '', segments: [] }, result('Tchau.', 'portuguese', -0.3)],
    [result('Bye. (silence)', 'english', -0.31), result('Tchau.', 'portuguese', -0.3)],
  ];
  let n = 0;
  for (const auto of autos) {
    for (const [en, pt] of others) {
      const table: Record<string, SttDecodeResult> = { auto, en, pt };
      const a = fakeDecoder(table);
      const b = fakeDecoder(table);
      const now = await decideTranscript(a.decode);
      const old = await legacyDecide(b.decode);
      const label = JSON.stringify({ auto, en, pt });
      assert.equal(now.text, old.text, label);
      assert.equal(now.language, old.language, label);
      assert.equal(now.passes > 1, old.secondPass, label);
      assert.equal(now.passes, a.calls.length, label);
      assert.deepEqual(a.calls, b.calls, label);
      n++;
    }
  }
  assert.equal(n, autos.length * others.length);
});
