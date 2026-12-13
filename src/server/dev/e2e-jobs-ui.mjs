// Tela "Vagas" e vaga-alvo no Lobby (S9), no navegador de verdade (Chrome sem janela, pelo cdp.mjs):
// colar uma vaga sintética → extrair os requisitos → editar um → salvar; cruzamento pelo copiar e colar
// (um rascunho JSON sintético) → revisão → aplicar → notas na tela; de volta ao Lobby com a vaga
// escolhida, o tema "Requisitos da vaga" marcado com outro tema, os minutos de um tema trocados, e o
// pedido de início com `themeIds`, `jobTargetId` e `themeMinutes`.
//
// Só dados sintéticos (vaga, empresa, histórias), nunca um CV real.
// Precisa da interface construída (out/web, `npm run build`) e do Google Chrome (ou CHROME_PATH). Sem um
// deles, os testes aparecem como pulados. Sobe um servidor próprio, com login de desenvolvimento.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findChrome, launchChrome } from './cdp.mjs';

const POSTING = `# Backend Developer (synthetic)

Synthetic Widgets Ltd. builds pretend widgets for practice.

## Requirements

- 3+ years with Node.js
- Experience with PostgreSQL
- Writing automated tests

## Nice to have

- Kafka or another message queue

## Benefits

- Remote work
`;

export async function jobsUiTests(ctx) {
  const { root, test, startServer, stopServer, results } = ctx;
  const names = [
    'vagas na tela: colar uma vaga sintética, extrair os requisitos, editar um e salvar',
    'vagas na tela: cruzamento por copiar e colar → revisão → aplicar → notas e história ligada na tela',
    'vagas na tela: "Usar no Lobby" escolhe a vaga; o tema "Requisitos da vaga" e os minutos vão no pedido de início; recarregar retoma a sessão',
    'vagas na tela: ler a vaga de PDF e DOCX (no navegador) → texto no campo → extrair requisitos; desfazer; PDF escaneado e arquivo não aceito dão erro e mantêm o texto',
  ];
  const webIndex = path.join(root, 'out/web/index.html');
  const chrome = findChrome();
  const why = !existsSync(webIndex) ? 'falta out/web (rode `npm run build`)' : !chrome ? 'Google Chrome não encontrado (CHROME_PATH)' : null;
  if (why) {
    console.log(`skip vagas no navegador: ${why}`);
    for (const name of names) {
      results.push({ name, ok: true, skipped: true });
      console.log(`skip ${name}`);
    }
    return;
  }

  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'il-e2e-jobs-'));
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

  // A synthetic card with one story (the match notes may only link the student's stories) and the
  // connector token ("Entrar na chamada" needs it). No CV: the screen says the cross-reference uses the card.
  const prof = await api('PUT', '/api/profile', {
    nome: 'Synthetic Student',
    cargo: 'Backend Developer',
    anos_experiencia: 4,
    stack: ['Node.js', 'PostgreSQL'],
    stories: [{ id: 'story-1', title: 'Synthetic payments rewrite', S: 'A slow synthetic API.', T: 'Make it faster.', A: 'Added caching and tests.', R: 'Latency went down.' }],
  });
  assert.equal(prof.status, 200, JSON.stringify(prof.json));
  const storyId = prof.json.stories?.[0]?.id ?? 'story-1';
  assert.equal((await api('POST', '/api/connector/token')).status, 200);

  // Synthetic job files (generated in code, as in the S3 tests), a scanned-like PDF and a non-document.
  const { makePdf, syntheticJobPdf, syntheticJobDocx } = await import('../../renderer/src/extract/testFixtures.ts');
  const jobPdf = path.join(dataDir, 'synthetic-job.pdf');
  const jobDocx = path.join(dataDir, 'synthetic-job.docx');
  const scanPdf = path.join(dataDir, 'scanned-job.pdf');
  const notDoc = path.join(dataDir, 'job-notes.txt');
  writeFileSync(jobPdf, syntheticJobPdf());
  writeFileSync(jobDocx, syntheticJobDocx());
  writeFileSync(scanPdf, makePdf([[]]));
  writeFileSync(notDoc, 'Requirements\n- plain text is not a PDF or DOCX\n');

  const browser = await launchChrome();
  let jobId = null;
  try {
    const page = await browser.newPage(`${base}/?screen=jobs`);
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
    const jobs = async () => (await api('GET', '/api/jobs')).json?.jobs ?? [];

    await test(names[0], async () => {
      await click('button[name=job-new]');
      await setValue('input[name=job-title]', 'Backend Developer');
      await setValue('input[name=job-company]', 'Synthetic Widgets Ltd.');
      await setValue('textarea[name=job-markdown]', POSTING);
      assert.match(await textOf('[data-testid=job-size]'), /KB de 30 KB/);
      await click('button[name=job-extract]');
      await page.waitFor('document.querySelectorAll("input[name=req-text]").length === 4', 5000);
      assert.match(await textOf('[data-testid=job-requirements-summary]'), /4 requisitos: 3 obrigatórios, 1 desejável/);
      assert.equal(await value('input[name=req-text][data-req=req-1]'), '3+ years with Node.js');
      assert.equal(await page.evaluate('document.querySelector("input[name=req-must][data-req=req-4]").checked'), false, 'Kafka is nice to have');
      // Edit one requirement and save.
      await setValue('input[name=req-text][data-req=req-2]', 'Experience with PostgreSQL in production');
      // Extracting again asks before replacing (on screen), and cancel keeps the edit.
      await click('button[name=job-extract]');
      await page.waitFor('document.querySelector("button[name=job-extract-confirm]") !== null', 5000);
      await click('button[name=job-extract-cancel]');
      assert.equal(await value('input[name=req-text][data-req=req-2]'), 'Experience with PostgreSQL in production');
      await click('button[name=job-save]');
      await page.waitFor('document.querySelector("[data-testid=job-notice]")?.innerText.includes("Vaga salva")', 10000);
      const [job] = await jobs();
      assert.ok(job, 'the job was saved');
      jobId = job.id;
      assert.equal(job.title, 'Backend Developer');
      assert.equal(job.company, 'Synthetic Widgets Ltd.');
      assert.equal(job.companyMode, 'real');
      assert.deepEqual(
        job.requirements.map((r) => [r.id, r.text, r.kind]),
        [
          ['req-1', '3+ years with Node.js', 'must'],
          ['req-2', 'Experience with PostgreSQL in production', 'must'],
          ['req-3', 'Writing automated tests', 'must'],
          ['req-4', 'Kafka or another message queue', 'nice'],
        ],
      );
    });

    await test(names[1], async () => {
      assert.ok(jobId, 'the previous test saved the job');
      assert.match(await textOf('[data-testid=job-no-cv]'), /Sem CV salvo: o cruzamento usa só o seu cartão/);
      await click('button[name=job-crossref]');
      await page.waitFor('document.querySelector("[data-testid=job-draft-step]") !== null', 10000);
      assert.match(await textOf('[data-testid=job-draft-step]'), /\/mcp__interview-lab__draft-content/);
      // Fallback: open the details (it loads the prompt), paste a synthetic JSON draft.
      await page.evaluate('(() => { const d = document.querySelector("[data-testid=job-draft-step] details"); d.open = true; })()');
      await page.waitFor('(document.querySelector("textarea[name=job-prompt]")?.value ?? "").length > 20 && document.querySelector("textarea[name=job-prompt]").value !== "Carregando…"', 10000);
      const draft = {
        draft: {
          requirements: [
            { id: 'req-1', text: '3+ years with Node.js', kind: 'must' },
            { id: 'req-2', text: 'Experience with PostgreSQL in production', kind: 'must' },
            { id: 'req-3', text: 'Writing automated tests', kind: 'must' },
            { id: 'req-4', text: 'Kafka or another message queue', kind: 'nice' },
          ],
          matchNotes: [
            { requirementId: 'req-1', evidence: 'Four years of synthetic Node.js services.', storyIds: [storyId] },
            { requirementId: 'req-2', evidence: 'Synthetic payments database work.', storyIds: [] },
            { requirementId: 'req-3', evidence: 'Added tests in the synthetic rewrite.', storyIds: [storyId] },
            { requirementId: 'req-4', evidence: '', gap: 'No message queue experience yet.', storyIds: [] },
          ],
        },
        uncertain: [{ field: 'matchNotes[1].evidence', note: 'The card does not say how long.' }],
      };
      await setValue('textarea[name=job-reply]', JSON.stringify(draft));
      await click('button[name=job-send-reply]');
      await page.waitFor('document.querySelector("[data-testid=job-review]") !== null', 10000);
      const review = await textOf('[data-testid=job-review]');
      assert.match(review, /Four years of synthetic Node\.js services/);
      assert.match(review, /Synthetic payments rewrite/, 'linked stories are shown by title');
      assert.match(await textOf('[data-testid=job-review-notes]'), /matchNotes\[1\]\.evidence/);
      await click('button[name=job-import-apply]');
      await page.waitFor('document.querySelector("[data-testid=job-notice]")?.innerText.includes("Cruzamento aplicado")', 10000);
      assert.equal(await value('input[name=note-evidence][data-req=req-1]'), 'Four years of synthetic Node.js services.');
      assert.equal(await value('input[name=note-gap][data-req=req-4]'), 'No message queue experience yet.');
      assert.equal(await page.evaluate(`document.querySelector('input[name=note-story][data-req=req-1][value=${JSON.stringify(storyId)}]')?.checked ?? null`), true);
      const [job] = await jobs();
      assert.equal(job.matchNotes.length, 4);
      assert.deepEqual(job.matchNotes.find((m) => m.requirementId === 'req-1').storyIds, [storyId]);
    });

    await test(names[2], async () => {
      assert.ok(jobId, 'the first test saved the job');
      await click('button[name=job-use]');
      await page.waitFor(`document.querySelector("#lobby-job")?.value === ${q(jobId)}`, 15000);
      assert.equal(await page.evaluate('localStorage.getItem("il.jobTargetId")'), jobId);
      await page.waitFor('document.querySelector(".theme-list input[value=job]") !== null', 5000);
      assert.match(await textOf('[data-testid=lobby-context]'), /Vaga ✓ \(4 requisitos\)/);
      assert.match(await textOf('[data-testid=lobby-simulation]'), /Simulação/);
      assert.match(await textOf('.invite__head'), /Backend Developer/);
      assert.match(await textOf('.invite__head'), /Synthetic Widgets Ltd\./);
      // Exactly screening-call + job checked.
      const checked = () => page.evaluate('[...document.querySelectorAll(".theme-list input[type=checkbox]")].filter((i) => i.checked).map((i) => i.value)');
      for (const id of await checked()) await page.evaluate(`document.querySelector('.theme-list input[value=${JSON.stringify(id)}]').click()`);
      await page.evaluate('document.querySelector(".theme-list input[value=screening-call]").click()');
      await page.evaluate('document.querySelector(".theme-list input[value=job]").click()');
      await page.waitFor('document.querySelector(".theme-total")?.textContent.includes("2 temas")', 5000);
      assert.deepEqual((await checked()).sort(), ['job', 'screening-call']);
      // The virtual theme runs after screening (canonical order) and has its own minutes field (6 by default).
      assert.match(await textOf('.theme-total'), /ordem: .+ → Requisitos da vaga → Encerramento/);
      assert.equal(await value('input[name=theme-minutes][data-theme=job]'), '6');
      const hint = (await api('GET', '/api/lobby')).json.themes.find((t) => t.id === 'screening-call').durationHintMin;
      const mine = hint === 5 ? 4 : 5;
      await setValue('input[name=theme-minutes][data-theme=screening-call]', String(mine));
      await page.waitFor(`document.querySelector(".theme-total")?.textContent.startsWith("Total previsto: ${mine + 6} min")`, 5000);
      assert.deepEqual(JSON.parse(await page.evaluate('localStorage.getItem("il.themeMinutes")')), { 'screening-call': mine });
      // Too many minutes block the call.
      await setValue('input[name=theme-minutes][data-theme=job]', '40');
      assert.equal(await value('input[name=theme-minutes][data-theme=job]'), '12', 'clamped to 12');
      await setValue('input[name=theme-minutes][data-theme=screening-call]', '12');
      await page.waitFor('document.querySelector(".theme-total__over") !== null', 5000);
      assert.equal(await page.evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Entrar na chamada'))?.disabled`), true);
      await setValue('input[name=theme-minutes][data-theme=job]', '6');
      await setValue('input[name=theme-minutes][data-theme=screening-call]', String(mine));
      await page.waitFor('document.querySelector(".theme-total__over") === null', 5000);

      // Capture the start request in the page (the server may not echo every field in its snapshot).
      await page.evaluate(`(() => {
        const orig = window.fetch;
        window.__startBodies = [];
        window.fetch = (input, init) => {
          const url = typeof input === 'string' ? input : input.url;
          if (url.includes('/api/interview/start') && init?.body) window.__startBodies.push(JSON.parse(init.body));
          return orig(input, init);
        };
      })()`);
      await page.waitFor(`[...document.querySelectorAll('button')].some((b) => b.textContent.includes('Entrar na chamada') && !b.disabled)`, 10000);
      await page.evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Entrar na chamada') && !b.disabled).click()`);
      await page.waitFor('document.querySelector(".call") !== null', 10000);
      await page.waitFor('(window.__startBodies ?? []).length > 0', 10000);
      const [body] = await page.evaluate('window.__startBodies');
      assert.deepEqual([...body.themeIds].sort(), ['job', 'screening-call']);
      assert.equal(body.jobTargetId, jobId);
      assert.deepEqual(body.themeMinutes, { 'screening-call': mine }, 'only the minutes the student changed');
      assert.match(await page.evaluate('document.body.innerText'), /Simulação — entrevista de prática; a empresa real não participa/);
      // The session carries the job and the minutes; reloading the call resumes it (the resume check
      // compares job and minutes too).
      let cur = null;
      const t0 = Date.now();
      while (Date.now() - t0 < 10000) {
        cur = await api('GET', '/api/interview/current');
        if (cur.json?.sessionId && cur.json.state !== 'ended') break;
        await new Promise((r) => setTimeout(r, 200));
      }
      assert.ok(cur?.json?.sessionId, JSON.stringify(cur?.json));
      assert.deepEqual(cur.json.themeIds, ['screening-call', 'job']);
      if ('jobTargetId' in cur.json) assert.equal(cur.json.jobTargetId, jobId);
      if (cur.json.themeMinutes) assert.deepEqual(cur.json.themeMinutes, { 'screening-call': mine, job: 6 });
      const sid = cur.json.sessionId;
      await page.goto(`${base}/?screen=call`);
      await page.waitFor('document.querySelector(".call") !== null', 15000);
      await new Promise((r) => setTimeout(r, 1500));
      assert.equal((await api('GET', '/api/interview/current')).json.sessionId, sid, 'same session after the reload');
      assert.match(await page.evaluate('document.body.innerText'), /Simulação — entrevista de prática/);
      await api('POST', '/api/interview/end', { sessionId: sid });
    });

    await test(names[3], async () => {
      const before = (await jobs()).length;
      await page.goto(`${base}/?screen=jobs`);
      await click('button[name=job-new]');
      const pick = async (file) => {
        await page.waitFor('(() => { const e = document.querySelector("input[name=job-file]"); return e && !e.disabled; })()', 10000);
        const { root: doc } = await page.send('DOM.getDocument', { depth: 0 });
        const { nodeId } = await page.send('DOM.querySelector', { nodeId: doc.nodeId, selector: 'input[name=job-file]' });
        await page.send('DOM.setFileInputFiles', { nodeId, files: [file] });
      };
      const md = () => value('textarea[name=job-markdown]');

      // PDF over text the student had typed: replaced, with the file name and [Desfazer].
      await setValue('textarea[name=job-markdown]', 'Typed by hand before the file.');
      await pick(jobPdf);
      await page.waitFor('document.querySelector("[data-testid=job-file-done]") !== null', 20000);
      assert.match(await md(), /^#+ Backend Developer \(synthetic\)$/m);
      assert.match(await md(), /^- 3\+ years with Node\.js$/m);
      const done = await textOf('[data-testid=job-file-done]');
      assert.match(done, /Texto lido de synthetic-job\.pdf/);
      assert.match(done, /foi substituído/);
      assert.match(await textOf('[data-testid=job-size]'), /KB de 30 KB/);
      await click('button[name=job-file-undo]');
      assert.equal(await md(), 'Typed by hand before the file.');
      assert.equal(await page.evaluate('document.querySelector("[data-testid=job-file-done]")'), null);

      // Again, then the same requirement extraction as pasted text.
      await pick(jobPdf);
      await page.waitFor('/Backend Developer \\(synthetic\\)/.test(document.querySelector("textarea[name=job-markdown]").value)', 20000);
      await click('button[name=job-extract]');
      await page.waitFor('document.querySelectorAll("input[name=req-text]").length === 4', 5000);
      assert.equal(await value('input[name=req-text][data-req=req-1]'), '3+ years with Node.js');
      assert.equal(await value('input[name=req-text][data-req=req-4]'), 'Kafka or another message queue');
      assert.equal(await page.evaluate('document.querySelector("input[name=req-must][data-req=req-4]").checked'), false, 'Kafka is nice to have');

      // Scanned PDF (no text): a clear error, the field keeps its text.
      const kept = await md();
      await pick(scanPdf);
      await page.waitFor('document.querySelector("[data-testid=job-file-error]") !== null', 20000);
      assert.match(await textOf('[data-testid=job-file-error]'), /PDF escaneado/);
      assert.equal(await md(), kept);

      // Not a PDF/DOCX: the S3 error text, the field unchanged.
      await pick(notDoc);
      await page.waitFor('/não é PDF nem DOCX/.test(document.querySelector("[data-testid=job-file-error]")?.innerText ?? "")', 20000);
      assert.equal(await md(), kept);

      // DOCX replaces the PDF text; the error goes away.
      await pick(jobDocx);
      await page.waitFor('/Data Engineer \\(synthetic\\)/.test(document.querySelector("textarea[name=job-markdown]").value)', 20000);
      assert.equal(await page.evaluate('document.querySelector("[data-testid=job-file-error]")'), null);
      assert.match(await textOf('[data-testid=job-file-done]'), /Texto lido de synthetic-job\.docx/);
      await click('button[name=job-extract]');
      await page.waitFor('document.querySelector("button[name=job-extract-confirm]") !== null', 5000);
      await click('button[name=job-extract-confirm]');
      await page.waitFor('document.querySelectorAll("input[name=req-text]").length === 3', 5000);
      assert.equal(await value('input[name=req-text][data-req=req-2]'), 'Go');

      // Nothing was saved or uploaded by reading files: still the same jobs on the server.
      assert.equal((await jobs()).length, before);
    });
  } finally {
    await browser.close();
    await stopServer(server);
  }
}
