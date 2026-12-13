// Seletor do elenco no lobby, no navegador de verdade (Chrome sem janela, pelo cdp.mjs): os dois cartões,
// a troca automática dos papéis, os textos com o gênero, a escolha lembrada em `localStorage`, as vozes
// do navegador (`__ilVoice.snapshot().tts.voices`) e a chamada pedindo a sessão com o elenco escolhido.
//
// Precisa da interface construída (out/web, `npm run build`) e do Google Chrome (ou CHROME_PATH). Sem
// um deles, os testes aparecem como pulados (e o motivo sai no log). Sobe um servidor próprio, com login
// de desenvolvimento e câmera/microfone falsos no Chrome.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findChrome, launchChrome } from './cdp.mjs';

const BEHAVIORAL_ID = 'e2e-lobby-behavioral';

/** A small synthetic behavioral theme (2 blocks), written for this test. */
function behavioralTheme() {
  const question = (id, text, variation, followUp, mustHave) => ({
    id,
    text,
    variations: [variation],
    followUps: [followUp],
    intentPt: 'Ver se a pessoa conta uma história real, com começo, meio e fim.',
    goodAnswer: { mustHave, avoid: ['vague answers'], lengthHint: '2 or 3 sentences' },
    checks: [],
  });
  return {
    id: BEHAVIORAL_ID,
    title: 'Teamwork stories',
    summary: 'Two short stories about working with a team.',
    kind: 'behavioral',
    durationHintMin: 7,
    interviewer: { role: 'Team Lead' },
    blocks: [
      {
        id: 'helped-teammate',
        title: 'Helping a teammate',
        purpose: 'A short story about helping someone on the team.',
        answerFramework: 'star',
        grammarPointIds: [],
        questions: [
          question(
            'q-help',
            'Can you tell me about a time you helped a teammate finish a task?',
            'When did you last help someone on your team?',
            'What was the result for the team?',
            ['the situation', 'what you did'],
          ),
        ],
      },
      {
        id: 'disagreement',
        title: 'A disagreement',
        purpose: 'How the candidate handles a different opinion.',
        answerFramework: 'star',
        grammarPointIds: [],
        questions: [
          question(
            'q-disagree',
            'Tell me about a time you did not agree with a decision at work.',
            'Have you ever disagreed with your team?',
            'What did you learn from it?',
            ['the decision', 'how you talked about it'],
          ),
        ],
      },
    ],
    selfCheck: ['I told a real story.'],
  };
}

export async function lobbyTests(ctx) {
  const { root, test, startServer, stopServer, results } = ctx;
  const names = [
    'lobby: dois cartões, Ember entrevista e Nova é o coach por padrão',
    'lobby: escolher o Nova como entrevistador faz da Ember a coach (textos, localStorage, vozes)',
    'lobby: a escolha volta depois de recarregar',
    'lobby: a chamada pede a sessão com o elenco escolhido e retoma a mesma sessão ao recarregar',
    'lobby: outra chamada na mesma página, com outro elenco, começa com o elenco novo',
    'lobby: a lista mostra os temas publicados, com o screening-call marcado por padrão, e o nível salvo',
    'lobby: marcar um segundo tema atualiza o total e a ordem (canônica, com o encerramento); sem tema não entra',
    'lobby: nível B2 só nesta sessão; a chamada pede os temas na ordem canônica e o nível salvo não muda',
    'lobby: recarregar a chamada com dois temas e nível B2 retoma a mesma sessão',
  ];
  const webIndex = path.join(root, 'out/web/index.html');
  const chrome = findChrome();
  const why = !existsSync(webIndex) ? 'falta out/web (rode `npm run build`)' : !chrome ? 'Google Chrome não encontrado (CHROME_PATH)' : null;
  if (why) {
    console.log(`skip lobby no navegador: ${why}`);
    for (const name of names) {
      results.push({ name, ok: true, skipped: true });
      console.log(`skip ${name}`);
    }
    return;
  }

  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'il-e2e-lobby-'));
  const server = await startServer({
    NODE_ENV: 'test',
    IL_DEV_AUTH: '1',
    IL_DATA_DIR: dataDir,
    IL_RATE_AUTH_FAILS: '100000',
    IL_RATE_TOKENS: '100000',
  });
  // `localhost` (não 127.0.0.1): é a origem que a interface usa no desenvolvimento.
  const base = server.base.replace('127.0.0.1', 'localhost');
  const api = async (method, p, body) => {
    const r = await fetch(`${server.base}${p}`, {
      method,
      headers: { Authorization: 'Bearer dev', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: r.status, json, headers: r.headers };
  };

  const browser = await launchChrome();
  try {
    const page = await browser.newPage(`${base}/`);
    const cards = () =>
      page.evaluate(`[...document.querySelectorAll('.cast-card')].map((b) => ({
        avatar: b.dataset.avatar, role: b.dataset.role, checked: b.getAttribute('aria-checked'),
        name: b.querySelector('.cast-card__name')?.textContent, label: b.querySelector('.cast-card__role')?.textContent,
        portrait: b.querySelector('img')?.naturalWidth ?? 0,
      }))`);
    const text = () => page.evaluate('document.querySelector(".lobby__panel")?.innerText ?? ""');
    const stored = () => page.evaluate('localStorage.getItem("il.cast")');
    const voices = () => page.evaluate('window.__ilVoice?.snapshot?.().tts.voices ?? null');

    await test(names[0], async () => {
      await page.waitFor('document.querySelectorAll(".cast-card img").length === 2 && [...document.querySelectorAll(".cast-card img")].every((i) => i.complete && i.naturalWidth > 0)', 15000);
      const c = await cards();
      assert.deepEqual(
        c.map(({ avatar, role, checked, name }) => ({ avatar, role, checked, name })),
        [
          { avatar: 'ember', role: 'interviewer', checked: 'true', name: 'Angela Martin' },
          { avatar: 'nova', role: 'coach', checked: 'false', name: 'Miguel' },
        ],
      );
      assert.ok(c.every((x) => x.portrait > 0), 'os retratos carregam');
      const t = await text();
      assert.match(t, /Entrevistadora\s+Angela Martin/);
      assert.match(t, /Miguel, seu coach/);
      assert.equal(await stored(), null);
      assert.deepEqual(await voices(), { interview: 'af_heart', coach: 'pm_alex' });
    });

    await test(names[1], async () => {
      await page.evaluate('document.querySelector(".cast-card[data-avatar=nova]").click()');
      await page.waitFor('document.querySelector(".cast-card[data-avatar=nova]")?.getAttribute("aria-checked") === "true"', 5000);
      const c = await cards();
      assert.deepEqual(
        c.map(({ avatar, role, checked, name, label }) => ({ avatar, role, checked, name, label })),
        [
          { avatar: 'ember', role: 'coach', checked: 'false', name: 'Bia', label: 'Coach · português' },
          { avatar: 'nova', role: 'interviewer', checked: 'true', name: 'Michael Scott', label: 'Entrevistador · inglês' },
        ],
      );
      const t = await text();
      assert.match(t, /Entrevistador\s+Michael Scott/);
      assert.doesNotMatch(t, /Entrevistadora/);
      assert.match(t, /Bia, sua coach/);
      assert.deepEqual(JSON.parse(await stored()), { interviewer: 'nova', coach: 'ember' });
      assert.deepEqual(await voices(), { interview: 'am_michael', coach: 'pf_dora' });
      // Teclado: seta volta para a Ember (grupo de opções).
      await page.evaluate('document.querySelector(".cast-card[data-avatar=nova]").focus()');
      await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
      await page.waitFor('document.querySelector(".cast-card[data-avatar=ember]")?.getAttribute("aria-checked") === "true"', 5000);
      assert.deepEqual(JSON.parse(await stored()), { interviewer: 'ember', coach: 'nova' });
      await page.evaluate('document.querySelector(".cast-card[data-avatar=nova]").click()');
      await page.waitFor('document.querySelector(".cast-card[data-avatar=nova]")?.getAttribute("aria-checked") === "true"', 5000);
    });

    await test(names[2], async () => {
      await page.reload();
      await page.waitFor('document.querySelectorAll(".cast-card").length === 2', 15000);
      const c = await cards();
      assert.deepEqual(
        c.map(({ avatar, role }) => ({ avatar, role })),
        [
          { avatar: 'ember', role: 'coach' },
          { avatar: 'nova', role: 'interviewer' },
        ],
      );
      assert.deepEqual(await voices(), { interview: 'am_michael', coach: 'pf_dora' });
    });

    await test(names[3], async () => {
      // A chamada só pede a sessão com o conector configurado (token gerado).
      assert.equal((await api('POST', '/api/connector/token')).status, 200);
      await page.goto(`${base}/?screen=call`);
      await page.waitFor('document.querySelector(".call") !== null', 15000);
      let cur = null;
      const t0 = Date.now();
      while (Date.now() - t0 < 10000) {
        cur = await api('GET', '/api/interview/current');
        if (cur.status === 200 && cur.json?.sessionId) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      assert.equal(cur?.status, 200);
      assert.deepEqual(cur.json.cast, { interviewer: 'nova', coach: 'ember' });
      assert.deepEqual(await voices(), { interview: 'am_michael', coach: 'pf_dora' });
      const body = await page.evaluate('document.body.innerText');
      assert.match(body, /O Michael entra na chamada/);
      // Recarregar a chamada retoma a mesma sessão (o elenco bate).
      const sid = cur.json.sessionId;
      await page.reload();
      await page.waitFor('document.querySelector(".call") !== null', 15000);
      await new Promise((r) => setTimeout(r, 1500));
      const again = await api('GET', '/api/interview/current');
      assert.equal(again.json.sessionId, sid);
      await api('POST', '/api/interview/end', { sessionId: sid });
    });

    await test(names[4], async () => {
      // Sem recarregar: fim da chamada → início → troca o elenco → entra de novo.
      const clickText = (t) =>
        page.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find((b) => b.textContent.includes(${JSON.stringify(t)}) && !b.disabled); b?.click(); return Boolean(b); })()`);
      await page.waitFor(`[...document.querySelectorAll('button')].some((b) => b.textContent.includes('Voltar para o início'))`, 10000);
      assert.ok(await clickText('Voltar para o início'));
      await page.waitFor('document.querySelectorAll(".cast-card").length === 2', 10000);
      await page.evaluate('document.querySelector(".cast-card[data-avatar=ember]").click()');
      await page.waitFor('document.querySelector(".cast-card[data-avatar=ember]")?.getAttribute("aria-checked") === "true"', 5000);
      await page.waitFor(`[...document.querySelectorAll('button')].some((b) => b.textContent.includes('Entrar na chamada') && !b.disabled)`, 10000);
      assert.ok(await clickText('Entrar na chamada'));
      await page.waitFor('document.querySelector(".call") !== null', 10000);
      let cur = null;
      const t0 = Date.now();
      while (Date.now() - t0 < 10000) {
        cur = await api('GET', '/api/interview/current');
        if (cur.json?.sessionId && cur.json.state !== 'ended') break;
        await new Promise((r) => setTimeout(r, 200));
      }
      assert.deepEqual(cur.json.cast, { interviewer: 'ember', coach: 'nova' });
      assert.match(await page.evaluate('document.body.innerText'), /Angela Martin/);
      assert.deepEqual(await voices(), { interview: 'af_heart', coach: 'pm_alex' });
      await api('POST', '/api/interview/end', { sessionId: cur.json.sessionId });
    });

    // ---- Several themes and the level of this session (S7) ----
    let options = { themes: [] };
    let savedLevel = null;
    const titleOf = (id) => options.themes.find((t) => t.id === id)?.title;
    const minutesOf = (id) => options.themes.find((t) => t.id === id)?.durationHintMin;
    const themeBoxes = () =>
      page.evaluate(`[...document.querySelectorAll('.theme-list input[type=checkbox]')].map((i) => ({ id: i.value, checked: i.checked, disabled: i.disabled }))`);
    const totalLine = () => page.evaluate('document.querySelector(".theme-total")?.textContent ?? ""');
    const clickTheme = (id) => page.evaluate(`document.querySelector('.theme-list input[value=${JSON.stringify(id)}]').click()`);
    const enterDisabled = () =>
      page.evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Entrar na chamada'))?.disabled ?? null`);
    const waitSession = async (notId) => {
      let cur = null;
      const t0 = Date.now();
      while (Date.now() - t0 < 10000) {
        cur = await api('GET', '/api/interview/current');
        if (cur.json?.sessionId && cur.json.sessionId !== notId && cur.json.state !== 'ended') break;
        await new Promise((r) => setTimeout(r, 200));
      }
      return cur;
    };
    let multiSid = null;

    await test(names[5], async () => {
      const created = await api('POST', '/api/themes', behavioralTheme());
      assert.equal(created.status, 200, JSON.stringify(created.json));
      const published = await api('POST', `/api/themes/${BEHAVIORAL_ID}/publish`);
      assert.equal(published.status, 200, JSON.stringify(published.json));
      options = (await api('GET', '/api/lobby')).json;
      savedLevel = (await api('GET', '/api/settings')).json.englishLevel;
      assert.ok(savedLevel && savedLevel !== 'B2', `saved level ${savedLevel}`);
      assert.ok(options.themes.some((t) => t.id === 'screening-call'), JSON.stringify(options.themes.map((t) => t.id)));
      assert.ok(options.themes.some((t) => t.id === BEHAVIORAL_ID));
      assert.equal(options.maxThemes, 3);
      await page.goto(`${base}/`);
      await page.waitFor('document.querySelectorAll(".theme-list input").length > 1', 15000);
      const boxes = await themeBoxes();
      assert.deepEqual(boxes.map((b) => b.id), options.themes.map((t) => t.id), 'the published themes, in the server order');
      assert.deepEqual(boxes.filter((b) => b.checked).map((b) => b.id), ['screening-call']);
      assert.ok(boxes.every((b) => !b.disabled));
      // A group with a label (fieldset + legend).
      assert.match(await page.evaluate('document.querySelector(".theme-list").closest("fieldset")?.querySelector("legend")?.textContent ?? ""'), /Temas desta entrevista/);
      const total = await totalLine();
      assert.match(total, new RegExp(`Total previsto: ${minutesOf('screening-call')} min · 1 tema · ordem: `));
      assert.doesNotMatch(total, /Encerramento/);
      await page.waitFor(`document.querySelector(".level-picker__saved")?.textContent === "(salvo: ${savedLevel})"`, 10000);
      assert.equal(await page.evaluate('document.querySelector("#lobby-level").value'), savedLevel);
      assert.equal(await page.evaluate('document.querySelector("label[for=lobby-level]")?.textContent'), 'Seu nível nesta entrevista');
      const t = await text();
      assert.match(t, new RegExp(`inglês ${savedLevel}`));
      if (options.company) assert.match(t, new RegExp(options.company.name));
    });

    await test(names[6], async () => {
      // Unchecking the only theme leaves none: no call.
      await clickTheme('screening-call');
      await page.waitFor('document.querySelector(".theme-total")?.textContent.includes("Escolha pelo menos um tema")', 5000);
      assert.equal(await enterDisabled(), true);
      // Behavioral first, screening second: the order shown (and asked) is still the canonical one.
      await clickTheme(BEHAVIORAL_ID);
      await clickTheme('screening-call');
      await page.waitFor('document.querySelector(".theme-total")?.textContent.includes("2 temas")', 5000);
      const total = await totalLine();
      const minutes = minutesOf('screening-call') + minutesOf(BEHAVIORAL_ID);
      assert.equal(total, `Total previsto: ${minutes} min · 2 temas · ordem: ${titleOf('screening-call')} → ${titleOf(BEHAVIORAL_ID)} → Encerramento`);
      assert.deepEqual(JSON.parse(await page.evaluate('localStorage.getItem("il.themes")')), [BEHAVIORAL_ID, 'screening-call']);
      assert.equal(await enterDisabled(), false);
      assert.match(await text(), new RegExp(`cerca de ${minutes} minutos`));
    });

    await test(names[7], async () => {
      const before = (await api('GET', '/api/interview/current')).json?.sessionId ?? null;
      await page.evaluate(`(() => {
        const sel = document.querySelector('#lobby-level');
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, 'B2');
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await page.waitFor('document.querySelector("#lobby-level").value === "B2"', 5000);
      assert.equal(await page.evaluate('sessionStorage.getItem("il.sessionLevel")'), savedLevel === 'B2' ? null : 'B2');
      assert.match(await text(), /inglês B2/);
      assert.match(await page.evaluate('document.querySelector(".level-picker__saved")?.textContent'), new RegExp(`salvo: ${savedLevel}`));
      await page.evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Entrar na chamada') && !b.disabled).click()`);
      await page.waitFor('document.querySelector(".call") !== null', 10000);
      const cur = await waitSession(before);
      assert.equal(cur?.status, 200);
      assert.ok(cur.json.sessionId && cur.json.sessionId !== before, JSON.stringify(cur?.json));
      assert.deepEqual(cur.json.themeIds, ['screening-call', BEHAVIORAL_ID], 'canonical order: screening first');
      assert.equal(cur.json.level?.level, 'B2');
      assert.ok(cur.json.blocks.some((b) => b.id.startsWith(`${BEHAVIORAL_ID}/`)), JSON.stringify(cur.json.blocks));
      assert.equal((await api('GET', '/api/settings')).json.englishLevel, savedLevel, 'the saved level does not change');
      multiSid = cur.json.sessionId;
    });

    await test(names[8], async () => {
      assert.ok(multiSid, 'the previous test started the session');
      // A reload of the call screen (the screen is not in the URL, so open it as the earlier test does).
      await page.goto(`${base}/?screen=call`);
      await page.waitFor('document.querySelector(".call") !== null', 15000);
      await new Promise((r) => setTimeout(r, 1500));
      const again = await api('GET', '/api/interview/current');
      assert.equal(again.json.sessionId, multiSid);
      assert.equal(again.json.level?.level, 'B2');
      assert.deepEqual(again.json.themeIds, ['screening-call', BEHAVIORAL_ID]);
      assert.equal((await api('GET', '/api/settings')).json.englishLevel, savedLevel);
      await api('POST', '/api/interview/end', { sessionId: multiSid });
    });
  } finally {
    await browser.close();
    await stopServer(server);
  }
}
