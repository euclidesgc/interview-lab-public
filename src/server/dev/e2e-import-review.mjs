// Tela de importação (S8b), no navegador de verdade (Chrome sem janela, pelo cdp.mjs): fonte (PDF
// sintético ou texto colado) → texto extraído → rascunho (agente falso pelo prompt `draft-content`, com
// a tela fazendo polling, ou copiar e colar) → revisão nos campos do editor → salvar ou descartar. O
// texto-fonte some do servidor ao salvar ou descartar; o apoio de nível só salva depois do aviso de que
// vai ao ar na hora.
//
// Só arquivos sintéticos (gerados em código pelo testFixtures.ts), nunca material de aula.
// Precisa da interface construída (out/web, `npm run build`) e do Google Chrome (ou CHROME_PATH). Sem um
// deles, os testes aparecem como pulados. Sobe um servidor próprio, com login de desenvolvimento (`dev` é admin).

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findChrome, launchChrome } from './cdp.mjs';
import { FakeDraftingAgent } from './fake-drafting-agent.mjs';

export async function importReviewTests(ctx) {
  const { root, test, startServer, stopServer, results } = ctx;
  const names = [
    'importação na tela: PDF sintético → texto → rascunho do agente falso (polling) → revisão editada → tema salvo como rascunho v1; o texto-fonte é apagado',
    'importação na tela: copiar e colar (JSON inválido recusado, depois válido) → revisão → descartar apaga texto e rascunho e não cria tema',
    'importação na tela: apoio de nível avisa que vai ao ar, só salva com a confirmação, e substitui um apoio existente',
    'importação na tela: importação aberta aparece na lista, continua de onde parou e pode ser descartada dali',
    'importação na tela: PDF de 3 páginas tira o rodapé repetido, recorta as páginas e refaz sem reler o arquivo; nada sobe antes de pedir o rascunho',
  ];
  const webIndex = path.join(root, 'out/web/index.html');
  const chrome = findChrome();
  const why = !existsSync(webIndex) ? 'falta out/web (rode `npm run build`)' : !chrome ? 'Google Chrome não encontrado (CHROME_PATH)' : null;
  if (why) {
    console.log(`skip importação no navegador: ${why}`);
    for (const name of names) {
      results.push({ name, ok: true, skipped: true });
      console.log(`skip ${name}`);
    }
    return;
  }

  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'il-e2e-import-'));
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
  const tok = await api('POST', '/api/connector/token');
  assert.equal(tok.status, 200);
  const agent = async () => {
    const a = new FakeDraftingAgent({ url: `${server.base}/mcp`, token: tok.json.token });
    await a.connect();
    return a;
  };

  // PDF sintético: uma linha por instrução do agente falso, bem espaçadas para não virarem um parágrafo só.
  const { makePdf } = await import('../../renderer/src/extract/testFixtures.ts');
  const lines = [
    'Theme: Synthetic Import Lab',
    'Block: Profile',
    'Q: Tell me about your current role.',
    'Follow-up: What do you do on a normal day?',
    'Block: Motivation',
    'Q: Why do you want to work here?',
  ];
  const deckPath = path.join(dataDir, 'synthetic-deck.pdf');
  writeFileSync(
    deckPath,
    makePdf([1, 2, 3].map((n) => [
      { text: `Slide ${n} heading line`, x: 72, y: 700, size: 11 },
      { text: `Content only on page ${n}.`, x: 72, y: 640, size: 11 },
      { text: 'Synthetic Deck Footer', x: 72, y: 40, size: 9 },
    ])),
  );
  const pdfPath = path.join(dataDir, 'synthetic-lesson.pdf');
  writeFileSync(pdfPath, makePdf([lines.map((text, i) => ({ text, x: 72, y: 700 - i * 48, size: 11 }))]));

  const browser = await launchChrome();
  const imports = async () => (await api('GET', '/api/content-imports')).json.imports;
  try {
    const page = await browser.newPage(`${base}/?screen=content`);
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
    const openImport = async () => {
      await page.goto(`${base}/?screen=content`);
      await click('button[name=open-import]');
      await page.waitFor('document.querySelector("select[name=import-target]") !== null', 10000);
    };
    const pasteSource = async (text) => {
      await click('input[name=import-source][value=paste]');
      await setValue('textarea[name=import-paste]', text);
      await click('button[name=import-use-paste]');
      await page.waitFor('document.querySelector("textarea[name=import-text]") !== null', 5000);
    };
    const waitReview = () => page.waitFor('document.querySelector(".content-import__review") !== null', 15000);
    let themeId = null;

    await test(names[0], async () => {
      await openImport();
      const { root: doc } = await page.send('DOM.getDocument', { depth: 0 });
      await page.waitFor('document.querySelector("input[name=import-file]") !== null', 5000);
      const { nodeId } = await page.send('DOM.querySelector', { nodeId: doc.nodeId, selector: 'input[name=import-file]' });
      await page.send('DOM.setFileInputFiles', { nodeId, files: [pdfPath] });
      await page.waitFor('document.querySelector("textarea[name=import-text]") !== null', 20000);
      const text = await value('textarea[name=import-text]');
      for (const l of lines) assert.match(text, new RegExp(`^${l.replace(/[.?]/g, '\\$&')}$`, 'm'), `linha "${l}" no texto extraído:\n${text}`);
      assert.equal(await value('input[name=import-page-from]'), '1');

      await click('button[name=import-create]');
      await page.waitFor('document.querySelector(".content-import__status")?.dataset.status === "pending"', 10000);
      assert.match(await textOf('[data-testid=draft-step]'), /\/mcp__interview-lab__draft-content/);
      const [open] = await imports();
      assert.equal(open.status, 'pending');
      assert.equal(open.sourceLabel, 'synthetic-lesson.pdf');

      // O agente falso rascunha pelo MCP; a tela descobre sozinha (polling) e abre a revisão.
      const drafted = await (await agent()).run();
      assert.deepEqual(drafted, [open.id]);
      await waitReview();
      assert.match(await textOf('[data-testid=review-source]'), /Q: Tell me about your current role\./);
      assert.match(await textOf('[data-testid=review-notes]'), /summary/);
      assert.equal(await value('input[name=import-theme-id]'), 'synthetic-import-lab');
      assert.equal(await value('input[name=theme-title]'), 'Synthetic Import Lab');

      themeId = 'synthetic-import-reviewed';
      await setValue('input[name=import-theme-id]', themeId);
      await setValue('input[name=theme-title]', 'Synthetic Import Lab (revisado)');
      await setValue('textarea[name=theme-summary]', 'Reviewed after import.');
      await click('button[name=import-save]');
      await page.waitFor('document.querySelector("[data-testid=import-done]") !== null', 10000);
      assert.match(await textOf('[data-testid=import-done]'), /salvo como rascunho/);

      const t = await api('GET', `/api/themes/${themeId}`);
      assert.equal(t.status, 200);
      assert.equal(t.json.theme.status, 'draft');
      assert.equal(t.json.theme.version, 1);
      assert.equal(t.json.liveVersion, null, 'importar não publica');
      assert.equal(t.json.theme.title, 'Synthetic Import Lab (revisado)');
      assert.equal(t.json.theme.summary, 'Reviewed after import.');
      assert.equal(t.json.theme.sourceLabel, 'synthetic-lesson.pdf');
      assert.deepEqual(
        t.json.theme.blocks.map((b) => [b.id, b.questions.map((x) => x.text)]),
        [
          ['profile', ['Tell me about your current role.']],
          ['motivation', ['Why do you want to work here?']],
        ],
      );
      const done = (await api('GET', `/api/content-imports/${open.id}`)).json.import;
      assert.equal(done.status, 'applied');
      assert.equal(done.sourceText, null, 'o texto-fonte foi apagado');

      // "Abrir o tema no editor" leva ao editor do S4.
      await click('button[name=import-open-theme]');
      await page.waitFor(`document.querySelector("input[name=theme-id]")?.value === ${q(themeId)}`, 10000);
    });

    await test(names[1], async () => {
      await openImport();
      await pasteSource(['Theme: Pasted Lesson', 'Block: Greeting', 'Q: How are you today?'].join('\n'));
      await click('button[name=import-create]');
      await page.waitFor('document.querySelector("[data-testid=draft-step]") !== null', 10000);
      await page.evaluate('document.querySelector(".content-import__fallback > summary").click()');
      await page.waitFor('/INTERVIEW LAB: CONTENT DRAFT REQUEST/.test(document.querySelector("textarea[name=import-prompt]")?.value ?? "")', 10000);
      const brief = FakeDraftingAgent.parseBrief(await value('textarea[name=import-prompt]'));
      assert.equal(brief.target, 'theme');
      assert.match(brief.source, /Q: How are you today\?/);

      await setValue('textarea[name=import-reply]', '{"draft": {not json');
      await click('button[name=import-send-reply]');
      await page.waitFor('/não é um JSON válido/.test(document.querySelector("[data-testid=import-error]")?.innerText ?? "")', 10000);
      assert.equal(await page.evaluate('document.querySelector(".content-import__review") === null'), true);

      const draft = FakeDraftingAgent.themeDraft(brief.source);
      await setValue('textarea[name=import-reply]', '```json\n' + JSON.stringify({ draft, uncertain: [{ field: 'blocks[0].purpose', note: 'Not in the text.' }] }) + '\n```');
      await click('button[name=import-send-reply]');
      await waitReview();
      assert.match(await textOf('[data-testid=review-notes]'), /blocks\[0\]\.purpose/);
      assert.equal(await value('input[name=import-theme-id]'), 'pasted-lesson');

      await click('button[name=import-discard]');
      await page.waitFor('/descartada/.test(document.querySelector("[data-testid=import-done]")?.innerText ?? "")', 10000);
      const imp = (await api('GET', `/api/content-imports/${brief.id}`)).json.import;
      assert.equal(imp.status, 'discarded');
      assert.equal(imp.sourceText, null);
      assert.equal(imp.draft, null);
      assert.equal((await api('GET', '/api/themes/pasted-lesson')).status, 404, 'descartar não cria tema');
    });

    await test(names[2], async () => {
      assert.ok(themeId, 'depende do tema do primeiro teste');
      const importPack = async () => {
        await openImport();
        await setValue('select[name=import-target]', 'level-pack');
        await setValue('select[name=import-theme]', themeId);
        await setValue('select[name=import-level]', 'A2');
        await pasteSource('Useful phrases for A2 students: I work as a developer.');
        await click('button[name=import-create]');
        await page.waitFor('document.querySelector("[data-testid=draft-step]") !== null', 10000);
        await (await agent()).run();
        await waitReview();
      };

      await importPack();
      assert.match(await textOf('[data-testid=live-warning]'), /vai ao ar assim que você salvar/);
      assert.doesNotMatch(await textOf('[data-testid=live-warning]'), /será substituído/);
      assert.equal(await page.evaluate('document.querySelector("button[name=import-save]").disabled'), true, 'sem a confirmação não salva');
      assert.equal((await api('GET', `/api/themes/${themeId}`)).json.packs.length, 0);
      await click('input[name=import-live-ack]');
      await click('button[name=import-save]');
      await page.waitFor('/já no ar/.test(document.querySelector("[data-testid=import-done]")?.innerText ?? "")', 10000);
      let packs = (await api('GET', `/api/themes/${themeId}`)).json.packs;
      assert.deepEqual(
        packs.map((p) => [p.level, p.frames.map((f) => f.blockId)]),
        [['A2', ['profile', 'motivation']]],
      );

      // Segunda importação do mesmo nível: o aviso diz que substitui, e salvar substitui.
      await importPack();
      assert.match(await textOf('[data-testid=live-warning]'), /O apoio A2 atual deste tema será substituído/);
      await page.evaluate(`(() => {
        const el = document.querySelector('input[name="vocab-0-term"]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, 'due date');
        el.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await click('input[name=import-live-ack]');
      await click('button[name=import-save]');
      await page.waitFor('/já no ar/.test(document.querySelector("[data-testid=import-done]")?.innerText ?? "")', 10000);
      packs = (await api('GET', `/api/themes/${themeId}`)).json.packs;
      assert.equal(packs.length, 1);
      assert.deepEqual(
        packs[0].vocabulary.map((v) => v.term),
        ['due date'],
      );
      assert.equal((await imports()).filter((i) => i.status === 'pending' || i.status === 'drafted').length, 0);
      assert.ok((await imports()).every((i) => i.sourceChars === null), 'nenhuma importação fechada guarda o texto');
    });

    await test(names[3], async () => {
      const created = await api('POST', '/api/content-imports', { target: 'theme', sourceText: 'Theme: Left Open\nBlock: One\nQ: Still there?', sourceLabel: 'left-open.txt' });
      assert.equal(created.status, 201);
      const id = created.json.import.id;
      const other = await api('POST', '/api/content-imports', { target: 'theme', sourceText: 'Theme: To Drop', sourceLabel: 'to-drop.txt' });
      await openImport();
      await page.waitFor(`document.querySelector('[data-import-id="${other.json.import.id}"]') !== null`, 10000);
      assert.match(await textOf('[data-testid=open-imports]'), /left-open\.txt · aguardando o Claude/);

      await page.evaluate(`document.querySelector('[data-import-id="${other.json.import.id}"] button[name=discard-open-import]').click()`);
      await page.waitFor(`document.querySelector('[data-import-id="${other.json.import.id}"]') === null`, 10000);
      assert.equal((await api('GET', `/api/content-imports/${other.json.import.id}`)).json.import.sourceText, null);

      await page.evaluate(`document.querySelector('[data-import-id="${id}"] button[name=resume-import]').click()`);
      await page.waitFor('document.querySelector(".content-import__status")?.dataset.status === "pending"', 10000);
      await (await agent()).run();
      await waitReview();
      assert.equal(await value('input[name=import-theme-id]'), 'left-open');
      await click('button[name=import-discard]');
      await page.waitFor('document.querySelector("[data-testid=import-done]") !== null', 10000);
      assert.equal((await api('GET', `/api/content-imports/${id}`)).json.import.status, 'discarded');
    });
    await test(names[4], async () => {
      const before = (await imports()).length;
      await openImport();
      const { root: doc } = await page.send('DOM.getDocument', { depth: 0 });
      await page.waitFor('document.querySelector("input[name=import-file]") !== null', 5000);
      const { nodeId } = await page.send('DOM.querySelector', { nodeId: doc.nodeId, selector: 'input[name=import-file]' });
      await page.send('DOM.setFileInputFiles', { nodeId, files: [deckPath] });
      await page.waitFor('document.querySelector("textarea[name=import-text]") !== null', 20000);
      let text = await value('textarea[name=import-text]');
      for (const n of [1, 2, 3]) assert.match(text, new RegExp(`Content only on page ${n}\\.`));
      assert.doesNotMatch(text, /Synthetic Deck Footer/, 'rodapé repetido sai por padrão');
      assert.match(await textOf('[data-testid=text-warnings]'), /cabeçalhos e rodapés/);
      assert.equal(await value('input[name=import-page-to]'), '3');

      // Só a página 2 (sem confirmação: o texto não foi editado à mão).
      await setValue('input[name=import-page-from]', '2');
      await setValue('input[name=import-page-to]', '2');
      await click('button[name=import-rebuild]');
      await page.waitFor('!/Content only on page 1/.test(document.querySelector("textarea[name=import-text]").value)', 5000);
      text = await value('textarea[name=import-text]');
      assert.match(text, /Content only on page 2\./);
      assert.doesNotMatch(text, /page [13]\./);
      assert.doesNotMatch(text, /Synthetic Deck Footer/, 'a limpeza vale para o documento inteiro, mesmo recortado');

      // Sem a limpeza, o rodapé volta.
      await click('input[name=import-strip]');
      await click('button[name=import-rebuild]');
      await page.waitFor('/Synthetic Deck Footer/.test(document.querySelector("textarea[name=import-text]").value)', 5000);
      assert.equal((await imports()).length, before, 'nada sobe antes de pedir o rascunho');
      await click('button[name=import-text-back]');
      await page.waitFor('document.querySelector("select[name=import-target]") !== null', 5000);
    });
  } finally {
    await browser.close();
    await stopServer(server);
  }
}
