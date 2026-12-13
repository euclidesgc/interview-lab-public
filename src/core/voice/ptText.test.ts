// Regras do texto da coach antes do espeak (ptText.ts) e o ajuste dos fonemas em inglês (ptG2p.ts).
// Os testes das regras são puros; os de ponta a ponta com o espeak-ng são pulados sem ele.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { isAcronym, isTechTerm, normalizeForEspeak, splitByLanguage, spellAcronym } from './ptText.ts';
import { cliticPhonemes, espeakBin, phonemizePt, postProcess, postProcessEn } from './ptG2p.ts';

/** "[en]trecho" para cada trecho inglês; o resto como está. */
const marked = (text: string) => splitByLanguage(text).map((s) => (s.lang === 'en' ? `[en]${s.text}` : s.text)).join('|');
const english = (text: string) => splitByLanguage(text).filter((s) => s.lang === 'en').map((s) => s.text);

test('segments always rebuild the original text', () => {
  for (const t of [
    'Você pode dizer: "I\'m really interested in this role because of the team."',
    'Vamos tentar de novo: why are you interested in this role?',
    'Fale do seu projeto em React e Node.js, e do deploy no Kubernetes.',
    'Sem problema! Vamos com calma.',
    '',
  ])
    assert.equal(splitByLanguage(t).map((s) => s.text).join(''), t);
});

test('quoted English is English, quotes stay with the Portuguese text', () => {
  assert.equal(
    marked('Você pode dizer: "I\'m really interested in this role because of the team."'),
    'Você pode dizer: "|[en]I\'m really interested in this role because of the team.|"',
  );
  assert.deepEqual(english('Use a palavra “strengths” na resposta.'), ['strengths']);
  // Uma palavra só com cara de inglês, fora das listas, não basta.
  assert.deepEqual(english('Ele chamou de "workaround" a solução.'), []);
  assert.deepEqual(english('Tente “Could you repeat that, please?” e espere.'), ['Could you repeat that, please?']);
});

test('quoted Portuguese stays Portuguese', () => {
  assert.deepEqual(english('Diga "não entendi" com calma.'), []);
  assert.deepEqual(english('Pode falar "pode repetir?" se precisar.'), []);
});

test('unquoted English runs are found without taking Portuguese words', () => {
  assert.deepEqual(english('Vamos tentar de novo: why are you interested in this role?'), ['why are you interested in this role']);
  assert.deepEqual(english('Tell me about yourself. Comece pelo seu cargo atual.'), ['Tell me about yourself']);
  assert.deepEqual(english('Agora responda: what are your strengths?'), ['what are your strengths']);
});

test('English questions keep their edge words (neutral or homograph)', () => {
  assert.deepEqual(english('Vamos de novo: how do you handle pressure?'), ['how do you handle pressure']);
  assert.deepEqual(english('what is your name?'), ['what is your name']);
  assert.deepEqual(english('Tente de novo: can you tell me about a time?'), ['can you tell me about a time']);
  assert.deepEqual(english('do you have any questions for me?'), ['do you have any questions for me']);
  assert.deepEqual(english('what tools do you use?'), ['what tools do you use']);
  assert.deepEqual(english('Diga "what tools do you use?"'), ['what tools do you use?']);
  assert.deepEqual(english('Sorry, could you repeat that, please?'), ['Sorry, could you repeat that, please']);
  // "for" e "use" existem em português.
  assert.deepEqual(english('Se for React, use o que você sabe.'), ['React']);
});

test('homographs and short Portuguese words stay Portuguese', () => {
  // "time" é equipe; "a", "do", "no", "come", "me", "real" existem em português.
  assert.deepEqual(english('Em 2023 você liderou um time de 5 pessoas.'), []);
  assert.deepEqual(english('Fale do que você fez no projeto e a parte real dele.'), []);
  assert.deepEqual(english('Ele come rápido e me disse isso.'), []);
  assert.deepEqual(english('Fale com calma e tente de novo.'), []);
  assert.deepEqual(english('Sem problema! Vamos com calma. Respire fundo e tente de novo.'), []);
});

test('technical terms are English even alone, Portuguese words between them stay', () => {
  assert.equal(
    marked('Fale do seu projeto em React e Node.js, e do deploy no Kubernetes.'),
    'Fale do seu projeto em |[en]React| e |[en]Node.js|, e do |[en]deploy| no |[en]Kubernetes|.',
  );
  assert.deepEqual(english('Quando ela perguntar sobre feedback, conte uma história.'), ['feedback']);
  assert.deepEqual(english('Fale do back-end em Spring Boot.'), ['back-end', 'Spring Boot']);
  assert.deepEqual(english('Sou React developer há três anos.'), ['React developer']);
});

test('acronyms are spelled: Portuguese letter names in pt, letters in en', () => {
  assert.equal(normalizeForEspeak('a pipeline de CI/CD na AWS', 'pt'), 'a pipeline de cê i cê dê na á dáblio ésse');
  assert.equal(normalizeForEspeak('a API e o RH', 'pt'), 'a á pê i e o érre agá');
  assert.equal(normalizeForEspeak('I worked with AWS and EC2', 'en'), 'I worked with A W S and E C 2');
  assert.equal(spellAcronym('APIs', 'pt'), 'á pê is');
  assert.equal(spellAcronym('APIs', 'en'), "A P I's");
});

test('acronyms read as words, and caps for emphasis, are not spelled', () => {
  assert.equal(normalizeForEspeak('pagar com PIX pela ONU', 'pt'), 'pagar com pix pela onu');
  assert.equal(normalizeForEspeak('o JSON da API REST', 'pt'), 'o Jason da á pê i rest');
  assert.equal(normalizeForEspeak('SIM, você pode! NÃO desista.', 'pt'), 'SIM, você pode! NÃO desista.');
  assert.ok(!isAcronym('I'));
  assert.ok(!isAcronym('Is'));
  assert.ok(isAcronym('CI'));
  assert.ok(isAcronym('S3'));
});

test('technical terms get the spelling espeak reads right, only in English', () => {
  assert.equal(normalizeForEspeak('Node.js', 'en'), 'Node J S');
  assert.equal(normalizeForEspeak('front-end', 'en'), 'front end');
  assert.equal(normalizeForEspeak('o projeto', 'pt'), 'o projeto');
});

test('English espeak output follows misaki EspeakFallback (American)', () => {
  assert.equal(postProcessEn('wˌa^ɪ ɑː^ɹ juː ˈɪntɹɛstᵻd ɪn ðɪs ɹˈo^ʊl'), 'wˌI ɑɹ ju ˈɪntɹɛstᵻd ɪn ðɪs ɹˈOl');
  assert.equal(postProcessEn('kˌuːbɚnˈɛɾiːz'), 'kˌubəɹnˈɛTiz');
  assert.equal(postProcessEn('nˈo^ʊd d^ʒˈe^ɪ ˈɛs'), 'nˈOd ʤˈA ˈɛs');
  assert.equal(postProcessEn('dᵻplˈɔ^ɪ'), 'dᵻplˈY');
  assert.equal(postProcessEn('(en)ɹˈiːl(pt-br)'), 'ɹˈil');
  assert.equal(postProcessEn('bˈʌʔn̩'), 'bˈʌtn');
});

test('Portuguese espeak output keeps the misaki EspeakG2P mapping', () => {
  assert.equal(postProcess('kˈa^ʊmæ'), 'kˈWmæ');
  assert.equal(postProcess('sˈe^ɪŋ'), 'sˈAŋ');
  assert.equal(postProcess('lˈe^ɪt^ʃy'), 'lˈAʧy');
});

test('unstressed Portuguese words between English parts use their in-sentence reading', () => {
  assert.equal(cliticPhonemes(' e '), 'i');
  assert.equal(cliticPhonemes('e do'), 'i dʊ');
  assert.equal(cliticPhonemes('no'), 'nʊ');
  assert.equal(cliticPhonemes('e projeto'), null);
});

/** Frases do roteiro e do kit de sobrevivência: o inglês que a coach cita e repete. */
function corpus() {
  const roteiro = parse(readFileSync('content/roteiros/mock-rapido-a1.yaml', 'utf8'));
  const kit = parse(readFileSync('content/shared/kit-sobrevivencia.yaml', 'utf8'));
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : []);
  const en: string[] = [];
  for (const b of roteiro.blocos)
    for (const s of [b.pergunta, ...list(b.variacoes), ...list(b.followups), ...list(b.chunks), ...list(b.chunks_followup)])
      // Fora os modelos com lacunas em português ("[cargo]").
      if (typeof s === 'string' && !/[[\]]/.test(s)) en.push(s);
  for (const e of kit.expressoes) en.push(...e.exemplos.filter((s: string) => !/[[\]]/.test(s)));
  const pt: string[] = [...roteiro.regras_entrevistador, ...roteiro.regras_coach.ajuda_gradual.map((n: { acao: string }) => n.acao)];
  for (const e of kit.expressoes) pt.push(...e.significado.split(' / '));
  return { en, pt };
}

test('every English line of the script is one English segment, quoted or not', () => {
  const { en } = corpus();
  assert.ok(en.length > 20);
  const words = (s: string) => (s.match(/[\p{L}\p{N}'’]+/gu) ?? []).join(' ');
  for (const s of en) {
    for (const said of [`Você pode dizer: "${s}"`, `Vamos de novo: ${s}`]) {
      const got = english(said);
      assert.equal(got.length >= 1, true, said);
      assert.equal(words(got.join(' ')), words(s), said);
    }
  }
});

test('Portuguese lines of the script get no English beyond technical terms', () => {
  for (const s of corpus().pt) assert.deepEqual(english(s).filter((w) => !w.split(/\s+/).every(isTechTerm)), [], s);
});

let skip: string | false = false;
try {
  execFileSync(espeakBin(), ['--version'], { stdio: 'ignore' });
} catch {
  skip = 'sem espeak-ng';
}

test('end to end with espeak-ng: English in English, Portuguese unchanged', { skip }, async () => {
  const q = await phonemizePt('Vamos tentar de novo: why are you interested in this role?');
  assert.match(q, /: wˌI ɑɹ ju ˈɪntɹɛstᵻd ɪn ðɪs ɹˈOl\?$/);
  const tech = await phonemizePt('Fale do seu projeto em React e Node.js, e do deploy no Kubernetes.');
  assert.match(tech, / ɹɪˈækt i nˈOd ʤˈA ˈɛs, i dʊ dᵻplˈY nʊ kˌubəɹnˈɛTiz\.$/);
  const acr = await phonemizePt('Mencione a pipeline de CI/CD.');
  assert.match(acr, / a pˈIplIn ʤy sˈe ˈi sˈe dˈe\.$/);
  // Português puro: o mesmo caminho de antes (misaki EspeakG2P, pt-br).
  assert.equal(await phonemizePt('Sem problema! Vamos com calma.'), 'sˈAŋ prˌoblˈemæ! vˌɐ̃mʊs koŋ kˈWmæ.');
});
