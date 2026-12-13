// "Gerar histórias do meu CV com meu Claude" no Cartão (Seu perfil), no navegador de verdade (Chrome sem
// janela, pelo cdp.mjs): sem CV salvo o pedido é recusado com a dica da aba CV; com um CV sintético, o
// pedido é criado (e retomado depois de recarregar a página); o agente falso (fake-drafting-agent.mjs)
// rascunha duas histórias (ou, se ele não souber o destino `cv`, uma resposta colada); a revisão chega
// sozinha; o cartão com mudanças não salvas bloqueia o salvar; com 3 + 2 > 4 o salvar fica bloqueado até
// marcar qual história do cartão sai; salvar grava 4 histórias, o formulário recarrega com elas e o
// "Salvar perfil" do próprio cartão não as apaga (formulário velho).
//
// Só dados sintéticos (perfil, CV, histórias), nunca um CV real.
// Precisa da interface construída (out/web, `npm run build`) e do Google Chrome (ou CHROME_PATH). Sem um
// deles, os testes aparecem como pulados. Sobe um servidor próprio, com login de desenvolvimento.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findChrome, launchChrome } from './cdp.mjs';
import { FakeDraftingAgent } from './fake-drafting-agent.mjs';

const CV = `# Synthetic Candidate

## Experience

Backend developer at Synthetic Widgets Ltd. (2020–2024).

- Migrated the synthetic billing service to PostgreSQL
- Built a synthetic CI pipeline with automated tests
- Mentored two synthetic interns
`;

const STORIES = [
  { id: 'story-1', title: 'Synthetic payments rewrite', S: 'A slow synthetic API.', T: 'Make it faster.', A: 'Added caching.', R: 'Latency went down.' },
  { id: 'story-2', title: 'Synthetic on-call cleanup', S: 'Too many synthetic alerts.', T: 'Reduce the noise.', A: 'Tuned the alerts.', R: 'Fewer pages at night.' },
  { id: 'story-3', title: 'Synthetic API docs', S: 'No docs for the synthetic API.', T: 'Write them.', A: 'Wrote an OpenAPI file.', R: 'Fewer questions.' },
];

/** Used only when the fake agent cannot draft a `cv` import (pasted as the student would). */
const PASTED = {
  draft: {
    stories: [
      { title: 'Migrated the synthetic billing service to PostgreSQL', S: 'A synthetic billing service.', T: 'Move it to PostgreSQL.', A: 'Planned and ran the migration.', R: '' },
      { title: 'Built a synthetic CI pipeline with automated tests', S: 'No CI.', T: 'Add one.', A: 'Built the pipeline.', R: '' },
    ],
  },
  uncertain: [{ field: 'stories[0].R', note: 'The CV gives no result for this.' }],
};

const EDITED_TITLE = 'Synthetic billing migration to PostgreSQL';

export async function cvStoriesUiTests(ctx) {
  const { root, test, startServer, stopServer, results } = ctx;
  const names = [
    'histórias do CV na tela: sem CV salvo, o pedido é recusado com a dica da aba CV',
    'histórias do CV na tela: pedido criado e retomado ao recarregar; o rascunho do agente chega sozinho na revisão',
    'histórias do CV na tela: cartão com mudanças não salvas e cartão cheio (3 + 2) bloqueiam o salvar até marcar a substituição',
    'histórias do CV na tela: salvar grava 4 histórias, o formulário recarrega e o "Salvar perfil" não as apaga',
  ];
  const webIndex = path.join(root, 'out/web/index.html');
  const chrome = findChrome();
  const why = !existsSync(webIndex) ? 'falta out/web (rode `npm run build`)' : !chrome ? 'Google Chrome não encontrado (CHROME_PATH)' : null;
  if (why) {
    console.log(`skip histórias do CV no navegador: ${why}`);
    for (const name of names) {
      results.push({ name, ok: true, skipped: true });
      console.log(`skip ${name}`);
    }
    return;
  }

  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'il-e2e-cv-stories-'));
  const server = await startServer({
    NODE_ENV: 'test',
    IL_DEV_AUTH: '1',
    IL_DATA_DIR: dataDir,
    IL_RATE_AUTH_FAILS: '100000',
    IL_RATE_TOKENS: '100000',
  });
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
    return { status: r.status, json };
  };

  const prof = await api('PUT', '/api/profile', {
    nome: 'Synthetic Student',
    cargo: 'Backend Developer',
    anos_experiencia: 4,
    stack: ['Node.js', 'PostgreSQL'],
    stories: STORIES,
  });
  assert.equal(prof.status, 200, JSON.stringify(prof.json));
  assert.deepEqual(prof.json.stories.map((s) => s.id), ['story-1', 'story-2', 'story-3']);
  const tok = await api('POST', '/api/connector/token');
  assert.equal(tok.status, 200);
  const cardStories = async () => (await api('GET', '/api/profile')).json?.profile?.stories ?? [];

  const browser = await launchChrome();
  let importId = null;
  let proposed = null;
  try {
    const page = await browser.newPage(`${base}/?screen=settings`);
    const q = (sel) => JSON.stringify(sel);
    const click = async (sel) => {
      await page.waitFor(`(() => { const e = document.querySelector(${q(sel)}); return e && !e.disabled; })()`, 10000);
      await page.evaluate(`document.querySelector(${q(sel)}).click()`);
    };
    const setValue = async (sel, v) => {
      await page.waitFor(`document.querySelector(${q(sel)}) !== null`, 10000);
      await page.evaluate(`(() => {
        const el = document.querySelector(${q(sel)});
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(v)});
        el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
      })()`);
    };
    const value = (sel) => page.evaluate(`document.querySelector(${q(sel)})?.value ?? null`);
    const textOf = (sel) => page.evaluate(`document.querySelector(${q(sel)})?.innerText ?? ''`);
    const disabled = (sel) => page.evaluate(`document.querySelector(${q(sel)})?.disabled ?? null`);
    // Settings → "Seu perfil" (the Cartão tab is the first one).
    const openProfile = async () => {
      await page.waitFor(`[...document.querySelectorAll('.settings__nav button')].some((b) => b.textContent.includes('Seu perfil'))`, 15000);
      await page.evaluate(`[...document.querySelectorAll('.settings__nav button')].find((b) => b.textContent.includes('Seu perfil')).click()`);
      await page.waitFor('document.querySelector("[data-testid=cv-drafting]") !== null && document.querySelector("input[autocomplete=name]")?.value === "Synthetic Student"', 15000);
    };
    const formTitles = () => page.evaluate('[...document.querySelectorAll(".story-list .story-card input")].map((i) => i.value)');

    await test(names[0], async () => {
      await openProfile();
      assert.deepEqual(await formTitles(), STORIES.map((s) => s.title));
      await click('button[name=cv-draft-start]');
      await page.waitFor('document.querySelector("[data-testid=cv-error]") !== null', 10000);
      const err = await textOf('[data-testid=cv-error]');
      assert.match(err, /CV/);
      assert.match(err, /Salve o seu CV na aba CV/);
      assert.equal(await page.evaluate('document.querySelector("button[name=cv-open-tab]") !== null'), true);
      assert.equal((await api('GET', '/api/content-imports')).json.imports.length, 0, 'no import without a CV');
    });

    await test(names[1], async () => {
      assert.equal((await api('PUT', '/api/documents/cv', { markdown: CV, sourceName: 'synthetic-cv.pdf' })).status, 200);
      await click('button[name=cv-draft-start]');
      await page.waitFor('document.querySelector("[data-testid=cv-draft-step]") !== null', 10000);
      assert.match(await textOf('[data-testid=cv-draft-step]'), /\/mcp__interview-lab__draft-content/);
      assert.equal(await page.evaluate('document.querySelector("[data-testid=cv-error]")'), null, 'the old error is gone');
      const open = (await api('GET', '/api/content-imports')).json.imports.filter((i) => i.target === 'cv');
      assert.equal(open.length, 1);
      importId = open[0].id;

      // Reloading resumes the same open import instead of offering to create another.
      await page.goto(`${base}/?screen=settings`);
      await openProfile();
      await page.waitFor('document.querySelector("[data-testid=cv-draft-step]") !== null', 10000);
      assert.equal(await page.evaluate('document.querySelector("button[name=cv-draft-start]")'), null);
      assert.equal((await api('GET', '/api/content-imports')).json.imports.filter((i) => i.target === 'cv').length, 1);

      // The fake agent drafts it over MCP; if it doesn't know `cv`, paste a reply as the student would.
      let viaAgent = false;
      try {
        const agent = new FakeDraftingAgent({ url: `${server.base}/mcp`, token: tok.json.token });
        await agent.connect();
        const done = await agent.run();
        viaAgent = done.includes(importId);
      } catch (e) {
        console.log(`     (agente falso sem o destino cv: ${String(e.message ?? e).split('\n')[0]}; usando colar)`);
      }
      if (!viaAgent) {
        await page.evaluate('(() => { const d = document.querySelector("[data-testid=cv-draft-step] details"); d.open = true; })()');
        await page.waitFor('(document.querySelector("textarea[name=cv-prompt]")?.value ?? "").length > 20 && document.querySelector("textarea[name=cv-prompt]").value !== "Carregando…"', 10000);
        await setValue('textarea[name=cv-reply]', JSON.stringify(PASTED));
        await click('button[name=cv-send-reply]');
      }
      // With the agent, the review comes from the polling (every 2.5 s).
      await page.waitFor('document.querySelector("[data-testid=cv-review]") !== null', 15000);
      const imp = (await api('GET', `/api/content-imports/${importId}`)).json.import;
      assert.equal(imp.status, 'drafted');
      proposed = imp.draft.stories;
      assert.equal(proposed.length, 2);
      assert.deepEqual(
        await page.evaluate('[...document.querySelectorAll("input[name=cv-story-title]")].map((i) => i.value)'),
        proposed.map((s) => s.title),
      );
      assert.match(await textOf('[data-testid=cv-review-notes]'), /Confira[\s\S]*stories\[0\]\.R/);
      // The card stories are listed by title, each with its own "Substituir no cartão".
      const existing = await textOf('[data-testid=cv-existing]');
      for (const s of STORIES) assert.match(existing, new RegExp(s.title));
      assert.match(existing, /Substituir no cartão/);
    });

    await test(names[2], async () => {
      assert.ok(proposed, 'the previous test reached the review');
      // Unsaved edits in the card block saving the stories.
      await setValue('input[autocomplete=name]', 'Synthetic Student Edited');
      await page.waitFor('document.querySelector("[data-testid=cv-dirty-note]") !== null', 5000);
      assert.match(await textOf('[data-testid=cv-dirty-note]'), /Salve ou desfaça as mudanças do cartão antes de salvar as histórias/);
      assert.equal(await disabled('button[name=cv-apply]'), true);
      await setValue('input[autocomplete=name]', 'Synthetic Student');
      await page.waitFor('document.querySelector("[data-testid=cv-dirty-note]") === null', 5000);

      // Edit a proposed title.
      await setValue('input[name=cv-story-title][data-i="0"]', EDITED_TITLE);
      // 3 on the card + 2 chosen > 4: blocked, nothing ticked for replacement.
      assert.equal(await disabled('button[name=cv-apply]'), true, 'blocked at 3 + 2');
      assert.match(await textOf('[data-testid=cv-count]'), /5 de 4/);
      assert.match(await textOf('[data-testid=cv-problem]'), /O cartão comporta 4 histórias/);
      // Unticking one proposal would fit too; tick it back and choose a replacement instead.
      await click('input[name=cv-story-keep][data-i="1"]');
      await page.waitFor('document.querySelector("button[name=cv-apply]")?.disabled === false', 5000);
      await click('input[name=cv-story-keep][data-i="1"]');
      await page.waitFor('document.querySelector("button[name=cv-apply]")?.disabled === true', 5000);
      await click('input[name=cv-replace][value=story-2]');
      await page.waitFor('document.querySelector("button[name=cv-apply]")?.disabled === false', 5000);
      assert.match(await textOf('[data-testid=cv-count]'), /4 de 4/);
      assert.equal(await page.evaluate('document.querySelector("[data-testid=cv-problem]")'), null);
      // Nothing was saved yet.
      assert.deepEqual((await cardStories()).map((s) => s.id), ['story-1', 'story-2', 'story-3']);
    });

    await test(names[3], async () => {
      assert.ok(proposed, 'the review was reached');
      const expected = ['Synthetic payments rewrite', 'Synthetic API docs', EDITED_TITLE, proposed[1].title];
      await click('button[name=cv-apply]');
      await page.waitFor('document.querySelector("[data-testid=cv-notice]")?.innerText.includes("Histórias salvas no cartão")', 10000);
      assert.match(await textOf('[data-testid=cv-notice]'), new RegExp(EDITED_TITLE));
      let stories = await cardStories();
      assert.equal(stories.length, 4);
      assert.deepEqual(stories.map((s) => s.title), expected);
      assert.ok(!stories.some((s) => s.id === 'story-2'), 'the replaced story is gone');
      assert.ok(!stories.some((s) => s.title === 'Synthetic on-call cleanup'));
      assert.equal(stories[2].S, proposed[0].S, 'the STAR parts were kept');
      assert.equal((await api('GET', `/api/content-imports/${importId}`)).json.import.status, 'applied');
      // The form reloaded from the saved profile: the new stories are on screen and nothing is dirty.
      await page.waitFor(`document.querySelectorAll(".story-list .story-card").length === 4`, 5000);
      assert.deepEqual(await formTitles(), expected);
      assert.equal(await page.evaluate('document.querySelector(".profile-form__actions .doc-panel__dirty")'), null);
      assert.equal(await page.evaluate('document.querySelector("button[name=cv-draft-start]") !== null'), true);
      // The card's own "Salvar perfil" sends the reloaded form: the stories stay.
      await click('.profile-form__actions button[type=submit]');
      await page.waitFor('document.querySelector(".profile-form__actions .profile-form__saved")?.innerText.includes("Perfil salvo")', 10000);
      stories = await cardStories();
      assert.deepEqual(stories.map((s) => s.title), expected);
      assert.ok(!stories.some((s) => s.id === 'story-2'));
      assert.equal(await value('input[autocomplete=name]'), 'Synthetic Student');
    });
  } finally {
    await browser.close();
    await stopServer(server);
  }
}
