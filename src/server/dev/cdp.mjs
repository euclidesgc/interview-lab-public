// Cliente mínimo do Chrome DevTools Protocol, sem dependências (o Node 24 já tem `WebSocket`). Sobe um
// Chrome sem janela com um perfil novo numa pasta temporária, abre abas e roda JavaScript nelas. Usado
// pelo gerador dos retratos dos avatares (scripts/avatar-portraits.mjs) e pelos testes de ponta a ponta.
//
//   const browser = await launchChrome({ args: ['--use-angle=swiftshader'] });
//   const page = await browser.newPage('http://localhost:5180/');
//   await page.waitFor('document.readyState === "complete"');
//   const title = await page.evaluate('document.title');
//   await browser.close(); // mata o processo e apaga o perfil temporário
//
// Flags de GPU ficam com quem chama (`args`): cada uso precisa de uma coisa.

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const MAC_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

/** Caminho do Chrome: `CHROME_PATH` ou o padrão do macOS. null se não houver. */
export function findChrome() {
  const p = process.env.CHROME_PATH || MAC_CHROME;
  return existsSync(p) ? p : null;
}

/**
 * Sobe o Chrome e conecta ao DevTools. `headless: false` abre janela (para depurar). `log(texto)`
 * recebe erros do console e exceções das páginas (padrão: stderr).
 */
export async function launchChrome({ headless = true, args = [], timeoutMs = 20000, log = (s) => process.stderr.write(`${s}\n`) } = {}) {
  const bin = findChrome();
  if (!bin) throw new Error('Chrome não encontrado (defina CHROME_PATH)');
  const profile = mkdtempSync(path.join(tmpdir(), 'il-chrome-'));
  const proc = spawn(
    bin,
    [
      ...(headless ? ['--headless=new'] : []),
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-extensions',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      ...args,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  const exited = new Promise((r) => proc.once('exit', r));

  const close = async () => {
    try {
      ws?.close();
    } catch {}
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill('SIGTERM');
      const t = setTimeout(() => proc.kill('SIGKILL'), 3000);
      await exited;
      clearTimeout(t);
    }
    // O Chrome às vezes ainda segura arquivos do perfil por um instante.
    for (let i = 0; i < 5; i++) {
      try {
        rmSync(profile, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  };

  let ws;
  try {
    // O endereço do DevTools sai no stderr: "DevTools listening on ws://...".
    const wsUrl = await new Promise((resolve, reject) => {
      let err = '';
      const t = setTimeout(() => reject(new Error(`o Chrome não abriu o DevTools:\n${err}`)), timeoutMs);
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (d) => {
        err += d;
        const m = /DevTools listening on (ws:\/\/\S+)/.exec(err);
        if (m) {
          clearTimeout(t);
          resolve(m[1]);
        }
      });
      proc.once('exit', (c) => reject(new Error(`o Chrome saiu (${c}):\n${err}`)));
    });
    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('falha ao conectar ao DevTools')), { once: true });
    });
  } catch (e) {
    await close();
    throw e;
  }

  // Uma conexão só para tudo; as abas vêm por sessão ("flatten").
  let nextId = 1;
  const pending = new Map();
  const listeners = new Set();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
      else resolve(msg.result);
    } else if (msg.method) {
      for (const l of listeners) l(msg);
    }
  });
  const send = (method, params = {}, sessionId, ms = timeoutMs) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const t = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP ${method}: sem resposta em ${ms} ms`));
      }, ms);
      pending.set(id, {
        resolve: (r) => (clearTimeout(t), resolve(r)),
        reject: (e) => (clearTimeout(t), reject(e)),
      });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  /** Espera um evento da sessão (registre antes de disparar a ação). */
  const once = (sessionId, method, ms = timeoutMs) => {
    let l;
    const p = new Promise((resolve, reject) => {
      const t = setTimeout(() => (listeners.delete(l), reject(new Error(`CDP: ${method} não chegou em ${ms} ms`))), ms);
      l = (msg) => {
        if (msg.sessionId === sessionId && msg.method === method) {
          clearTimeout(t);
          listeners.delete(l);
          resolve(msg.params);
        }
      };
      listeners.add(l);
    });
    return p;
  };

  async function newPage(url = 'about:blank') {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    listeners.add((msg) => {
      if (msg.sessionId !== sessionId) return;
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        log(`[página] exceção: ${d.exception?.description ?? d.text}`);
      } else if (msg.method === 'Runtime.consoleAPICalled' && (msg.params.type === 'error' || msg.params.type === 'warning')) {
        log(`[página] ${msg.params.type}: ${msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ')}`);
      }
    });
    await send('Page.enable', {}, sessionId);
    await send('Runtime.enable', {}, sessionId);

    const page = {
      sessionId,
      /** Comando CDP cru nesta aba. */
      send: (method, params) => send(method, params, sessionId),
      /** Abre o endereço e espera o `load`. */
      async goto(to, ms = timeoutMs) {
        const loaded = once(sessionId, 'Page.loadEventFired', ms);
        const r = await send('Page.navigate', { url: to }, sessionId);
        if (r.errorText) throw new Error(`falha ao abrir ${to}: ${r.errorText}`);
        await loaded;
      },
      /** Recarrega e espera o `load`. */
      async reload(ms = timeoutMs) {
        const loaded = once(sessionId, 'Page.loadEventFired', ms);
        await send('Page.reload', {}, sessionId);
        await loaded;
      },
      /** Avalia uma expressão (promessas são esperadas) e devolve o valor em JSON. */
      async evaluate(expression, ms = timeoutMs) {
        const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId, ms);
        if (r.exceptionDetails) {
          const d = r.exceptionDetails;
          throw new Error(`evaluate: ${d.exception?.description ?? d.text}`);
        }
        return r.result.value;
      },
      /** Espera a expressão dar verdadeiro (repete a cada 100 ms); devolve o valor. */
      async waitFor(expression, ms = timeoutMs) {
        const end = Date.now() + ms;
        let last;
        for (;;) {
          try {
            const v = await page.evaluate(expression, Math.max(1000, end - Date.now()));
            if (v) return v;
          } catch (e) {
            last = e; // a página pode estar no meio de um carregamento
          }
          if (Date.now() > end) throw new Error(`waitFor(${expression}): tempo esgotado${last ? ` (${last.message})` : ''}`);
          await new Promise((r) => setTimeout(r, 100));
        }
      },
      async close() {
        await send('Target.closeTarget', { targetId }).catch(() => {});
      },
    };
    if (url !== 'about:blank') await page.goto(url);
    return page;
  }

  return { process: proc, send, newPage, close };
}
