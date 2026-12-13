// e2e of the theme editor API (/api/themes..., src/server/themeAdmin.ts): admin-only CRUD, draft and
// publish versioning, level packs, prompt preview and delete. `themeApiTests` runs the same scenario on
// any server (e2e.mjs: disk storage; e2e-postgres.mjs: Postgres); it only touches its own theme ids
// (and reads screening-call), so the golden and Lobby tests are not affected.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { client, startServer, stopServer } from './e2e-helpers.mjs';
import { createFakeLogin } from './fake-login.mjs';

const LOGIN_URL = 'https://login.bmjtech.test';
const PUBLIC_URL = 'https://interview-lab.bmjtech.test';

function newTheme(id, title) {
  return {
    id,
    title,
    summary: 'Theme made by the e2e.',
    kind: 'behavioral',
    durationHintMin: 6,
    interviewer: { role: 'Engineering Manager' },
    blocks: [
      {
        id: 'block-1',
        title: 'A bug you fixed',
        purpose: 'A real story with action and result.',
        answerFramework: 'star',
        grammarPointIds: [],
        questions: [
          {
            id: 'q1',
            text: 'Tell me about a bug you fixed last year.',
            variations: ['What was a hard bug you fixed?'],
            followUps: ['How did you find it?'],
            intentPt: 'Ver se a pessoa conta um fato real.',
            goodAnswer: { mustHave: ['the bug', 'the fix'], avoid: ['blame'], lengthHint: '2 sentences' },
            checks: [],
          },
        ],
      },
    ],
    selfCheck: ['I said what I did.'],
  };
}

const packA1 = (themeId) => ({
  themeId,
  level: 'A1',
  hintTiming: 'after-attempt',
  frames: [{ blockId: 'block-1', step: 'A', template: 'I fixed the bug in [system-e2e].', slots: { 'system-e2e': ['the API', 'the app'] } }],
  vocabulary: [{ term: 'bug', glossPt: 'defeito', category: 'tech', blockId: 'block-1' }],
  commonMistakes: [{ wrong: 'I fix it yesterday', right: 'I fixed it yesterday', explanationPt: 'Passado simples.' }],
  explanationsPt: [{ blockId: 'block-1', text: 'Conte o que você fez.' }],
  modelAnswers: [{ blockId: 'block-1', text: 'Last year I fixed a bug in the API.' }],
  questionOverrides: [{ questionId: 'q1', simplerText: 'Tell me about a bug you fixed.' }],
});

/**
 * The scenario. `admin` and `student` are login handles for `client().call` (a bearer string or a
 * fake-login session). `origin`: header for writes with a cookie. `sql(text, params)`: optional, to
 * check the Postgres rows.
 */
export async function themeApiTests({ test, base, admin, student, origin, tag, label, sql }) {
  const c = client(base);
  const site = origin ? { Origin: origin } : {};
  const as = (who) => (method, p, body) => c.call(method, p, who, body, method === 'GET' ? {} : site);
  const A = as(admin);
  const S = as(student);
  const id = `e2e-theme-${tag}`;
  const T = `/api/themes/${id}`;
  const roteiros = async () => (await A('GET', '/api/roteiros')).json;

  await test(`editor de temas (${label}): aluna sem admin leva 403 \`somente_admin\` em todas as rotas (mesmo com corpo inválido) e nada é criado; sem login é 401`, async () => {
    const calls = [
      ['GET', '/api/themes'],
      ['POST', '/api/themes', newTheme(id, 'Hack')],
      ['POST', '/api/themes', 'not json'],
      ['GET', '/api/themes/screening-call'],
      ['PUT', '/api/themes/screening-call', { title: 'x' }],
      ['DELETE', T],
      ['POST', '/api/themes/screening-call/publish'],
      ['POST', '/api/themes/screening-call/preview', { level: 'A1' }],
      ['PUT', '/api/themes/screening-call/packs/A1', packA1('screening-call')],
      ['DELETE', '/api/themes/screening-call/packs/A1'],
    ];
    for (const [m, p, b] of calls) {
      const r = await S(m, p, b);
      assert.equal(r.status, 403, `${m} ${p}: ${JSON.stringify(r.json)}`);
      assert.equal(r.json.code, 'somente_admin');
      assert.equal(r.json.error, 'Só o administrador do sistema pode editar os temas.');
      const anon = await c.call(m, p, undefined, b);
      assert.equal(anon.status, 401, `${m} ${p} sem login`);
    }
    assert.equal((await A('GET', T)).status, 404, 'a aluna não criou o tema');
    const sc = (await A('GET', '/api/themes/screening-call')).json;
    assert.notEqual(sc.theme.title, 'x');
    assert.ok(sc.packs.some((p) => p.level === 'A1'), 'o apoio A1 do screening-call continua');
  });

  await test(`editor de temas (${label}): admin lista, cria rascunho v1 (fora do Lobby), recusa id repetido, alias e tema inválido`, async () => {
    const list = (await A('GET', '/api/themes')).json;
    const sc = list.themes.find((t) => t.id === 'screening-call');
    assert.ok(sc && sc.liveVersion >= 1 && sc.packLevels.includes('A1'), JSON.stringify(sc));
    assert.ok(list.grammarPointIds.length > 0);

    for (const dup of ['screening-call', 'mock-rapido-a1']) {
      const r = await A('POST', '/api/themes', newTheme(dup, 'Dup'));
      assert.equal(r.status, 409, dup);
      assert.equal(r.json.code, 'tema_existe');
    }
    const bad = await A('POST', '/api/themes', { ...newTheme(id, 'Bad'), blocks: [] });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /^Tema inválido: campo "blocks"/);
    assert.equal((await A('POST', '/api/themes', { ...newTheme('Bad Id', 'x') })).status, 400);
    assert.equal((await A('POST', '/api/themes', [1])).status, 400);

    // The client cannot pick status or version: a new theme is always a draft v1.
    const r = await A('POST', '/api/themes', { ...newTheme(id, 'E2E theme'), status: 'published', version: 9 });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.theme.status, 'draft');
    assert.equal(r.json.theme.version, 1);
    assert.equal(r.json.liveVersion, null);
    assert.deepEqual(r.json.packs, []);
    assert.equal(r.json.theme.interviewer.role, 'Engineering Manager');
    const item = (await A('GET', '/api/themes')).json.themes.find((t) => t.id === id);
    assert.deepEqual(item, { id, title: 'E2E theme', kind: 'behavioral', status: 'draft', version: 1, liveVersion: null, packLevels: [] });
    assert.ok(!(await roteiros()).some((t) => t.id === id), 'rascunho nunca publicado não aparece no Lobby');
    if (sql) assert.deepEqual(await sql('SELECT status, version, updated_by FROM interview_themes WHERE id = $1', [id]), [{ status: 'draft', version: 1, updated_by: 'dev' }]);
  });

  await test(`editor de temas (${label}): apoio A1 (ids conferidos contra o tema), prévia do prompt com e sem rascunho não salvo, e nada é gravado pela prévia`, async () => {
    const saved = await A('PUT', `${T}/packs/A1`, packA1('other-theme'));
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.deepEqual(saved.json.packs.map((p) => [p.themeId, p.level]), [[id, 'A1']], 'themeId e nível vêm da rota');
    const wrong = await A('PUT', `${T}/packs/A2`, { ...packA1(id), frames: [{ blockId: 'nope', template: 'x', slots: {} }] });
    assert.equal(wrong.status, 400);
    assert.match(wrong.json.error, /bloco "nope"/);
    assert.equal((await A('PUT', `${T}/packs/X9`, packA1(id))).status, 404);
    assert.equal((await A('PUT', '/api/themes/no-such-theme/packs/A1', packA1('no-such-theme'))).status, 404);

    const p = await A('POST', `${T}/preview`, { level: 'A1' });
    assert.equal(p.status, 200, JSON.stringify(p.json));
    assert.equal(p.json.packLevel, 'A1');
    assert.equal(p.json.chars, p.json.prompt.length);
    assert.match(p.json.prompt, /Tell me about a bug you fixed last year\./);
    assert.match(p.json.prompt, /I fixed the bug in \[system-e2e\]\./);
    const b2 = await A('POST', `${T}/preview`, { level: 'B2' });
    assert.equal(b2.json.packLevel, 'A1', 'o apoio de maior nível ≤ B2');
    // A prévia usa o perfil do nível pedido (S2), como a entrevista: B2, não o A1 do padrão.
    assert.match(p.json.prompt, /level A1 \(CEFR\)/);
    assert.match(b2.json.prompt, /level B2 \(CEFR\)/);
    assert.match(b2.json.prompt, /Candidate level: B2 \(CEFR\)/);
    assert.doesNotMatch(b2.json.prompt, /Candidate level: A1/);

    // Unsaved draft in the body: the prompt shows it, the stored theme does not change.
    const draft = newTheme(id, 'Unsaved');
    draft.blocks[0].questions[0].text = 'What bug did you fix this year (unsaved)?';
    const u = await A('POST', `${T}/preview`, { level: 'A1', theme: draft, packs: [] });
    assert.equal(u.status, 200, JSON.stringify(u.json));
    assert.match(u.json.prompt, /this year \(unsaved\)/);
    assert.equal(u.json.packLevel, null);
    assert.equal((await A('POST', `${T}/preview`, { level: 'Z1' })).status, 400);
    assert.equal((await A('POST', `${T}/preview`, { level: 'A1', theme: { ...draft, blocks: [] } })).status, 400);
    const after = (await A('GET', T)).json;
    assert.equal(after.theme.title, 'E2E theme');
    assert.equal(after.theme.version, 1);
  });

  await test(`editor de temas (${label}): publicar cria a versão (v1 no Lobby); salvar de novo vira rascunho de v2 sem tirar a v1 do Lobby; publicar v2; nada a publicar é 409`, async () => {
    const pub = await A('POST', `${T}/publish`);
    assert.equal(pub.status, 200, JSON.stringify(pub.json));
    assert.equal(pub.json.theme.status, 'published');
    assert.equal(pub.json.theme.version, 1);
    assert.equal(pub.json.liveVersion, 1);
    assert.equal((await roteiros()).find((t) => t.id === id)?.titulo, 'E2E theme');
    const again = await A('POST', `${T}/publish`);
    assert.equal(again.status, 409);
    assert.equal(again.json.code, 'nada_a_publicar');

    // The same theme sent back unchanged stays published (no empty draft).
    const same = await A('PUT', T, pub.json.theme);
    assert.equal(same.status, 200);
    assert.equal(same.json.theme.status, 'published');
    assert.equal(same.json.theme.version, 1);

    assert.equal((await A('PUT', T, { ...pub.json.theme, id: 'another-id' })).status, 400);
    const edit = { ...pub.json.theme, title: 'E2E theme v2', status: 'published', version: 50 };
    const d = await A('PUT', T, edit);
    assert.equal(d.status, 200, JSON.stringify(d.json));
    assert.equal(d.json.theme.status, 'draft');
    assert.equal(d.json.theme.version, 2);
    assert.equal(d.json.liveVersion, 1);
    assert.equal((await roteiros()).find((t) => t.id === id)?.titulo, 'E2E theme', 'o Lobby continua na v1');
    // Saving the draft again keeps it a draft of v2.
    assert.equal((await A('PUT', T, { ...edit, summary: 'second save' })).json.theme.version, 2);

    // A draft that drops a block the A1 pack uses is refused, and nothing changes.
    const dropped = { ...edit, blocks: [{ ...edit.blocks[0], id: 'block-2' }] };
    const refused = await A('PUT', T, dropped);
    assert.equal(refused.status, 400);
    assert.match(refused.json.error, /^O apoio A1 não combina com o tema/);
    assert.equal((await A('GET', T)).json.theme.blocks[0].id, 'block-1');

    const v2 = await A('POST', `${T}/publish`);
    assert.equal(v2.status, 200);
    assert.equal(v2.json.theme.version, 2);
    assert.equal(v2.json.liveVersion, 2);
    assert.equal(v2.json.theme.summary, 'second save');
    assert.equal((await roteiros()).find((t) => t.id === id)?.titulo, 'E2E theme v2');
    const item = (await A('GET', '/api/themes')).json.themes.find((t) => t.id === id);
    assert.deepEqual(item, { id, title: 'E2E theme v2', kind: 'behavioral', status: 'published', version: 2, liveVersion: 2, packLevels: ['A1'] });
    if (sql) {
      const versions = await sql('SELECT version, snapshot->>\'title\' AS title FROM interview_theme_versions WHERE theme_id = $1 ORDER BY version', [id]);
      assert.deepEqual(versions, [{ version: 1, title: 'E2E theme' }, { version: 2, title: 'E2E theme v2' }]);
    }
  });

  await test(`editor de temas (${label}): apagar apoio e tema (com versões e apoios); um tema do repositório não pode ser apagado`, async () => {
    const gone = await A('DELETE', `${T}/packs/A1`);
    assert.equal(gone.status, 200);
    assert.deepEqual(gone.json.packs, []);
    assert.equal((await A('DELETE', `${T}/packs/A1`)).status, 404);

    const repo = await A('DELETE', '/api/themes/screening-call');
    assert.equal(repo.status, 409);
    assert.equal(repo.json.code, 'tema_do_repositorio');
    assert.equal((await A('GET', '/api/themes/screening-call')).status, 200);

    await A('PUT', `${T}/packs/A1`, packA1(id));
    const del = await A('DELETE', T);
    assert.equal(del.status, 200, JSON.stringify(del.json));
    assert.equal((await A('GET', T)).status, 404);
    assert.equal((await A('DELETE', T)).status, 404);
    assert.ok(!(await roteiros()).some((t) => t.id === id));
    assert.ok(!(await A('GET', '/api/themes')).json.themes.some((t) => t.id === id));
    if (sql) {
      for (const table of ['interview_themes WHERE id', 'interview_theme_versions WHERE theme_id', 'theme_level_packs WHERE theme_id']) {
        assert.deepEqual(await sql(`SELECT 1 FROM ${table} = $1`, [id]), [], table);
      }
    }
    assert.equal((await A('PATCH', T)).status, 405);
  });
}

/** Disk storage (e2e.mjs): own server with the fake central login (owner = admin, student = not). */
export async function themeEditorTests(ctx) {
  const { test, root, dataDir } = ctx;
  const fake = createFakeLogin();
  const loginInternal = await fake.start();
  const dir = path.join(dataDir, 'temas-editor');
  const srv = await startServer(root, {
    NODE_ENV: 'test',
    LOGIN_URL,
    LOGIN_INTERNAL_URL: loginInternal,
    IL_PUBLIC_URL: PUBLIC_URL,
    SEED_ADMIN_EMAIL: 'dona-temas@example.test',
    SEED_ADMIN_NAME: 'Dona',
    IL_TEST_USER_EMAILS: 'aluna-temas@example.test',
    IL_SECRET: randomBytes(32).toString('hex'),
    IL_DATA_DIR: dir,
    IL_WEB_DIR: path.join(dataDir, 'no-web'),
    IL_TRUST_PROXY: '0',
  });
  try {
    const admin = fake.addSession({ email: 'dona-temas@example.test', name: 'Dona' });
    const student = fake.addSession({ email: 'aluna-temas@example.test', name: 'Aluna' });
    const tag = randomBytes(3).toString('hex');
    await themeApiTests({ test, base: srv.base, admin, student, origin: PUBLIC_URL, tag, label: 'disco' });

    await test('editor de temas (disco): com o cookie do admin, escrita vinda de outro site é 403 `origem_invalida`; o content.json não tem o tema apagado', async () => {
      const c = client(srv.base);
      const r = await c.call('POST', '/api/themes', admin, newTheme(`e2e-origin-${tag}`, 'x'), { Origin: 'https://evil.example' });
      assert.equal(r.status, 403);
      assert.equal(r.json.code, 'origem_invalida');
      const file = path.join(dir, 'content.json');
      assert.ok(existsSync(file));
      const content = JSON.parse(readFileSync(file, 'utf8'));
      for (const k of ['themes', 'versions']) assert.ok(!JSON.stringify(content[k]).includes(`e2e-theme-${tag}`), k);
      assert.ok(!content.packs.some((p) => p.themeId === `e2e-theme-${tag}`));
      assert.ok(!content.themes.some((t) => t.theme.id === `e2e-origin-${tag}`));
    });
  } finally {
    await stopServer(srv);
    await fake.stop();
  }
}
