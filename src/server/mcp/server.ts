// Endpoint MCP remoto (`POST /mcp`): Streamable HTTP, JSON-RPC 2.0, respostas application/json (sem
// SSE), sem dependências. Autenticado pelo token do conector do usuário (`Bearer il_...`).
//
// Métodos: initialize, notifications/*, ping, tools/list, tools/call (`interview_turn` e, para o
// rascunho de conteúdo, `content_next_import`/`content_submit_draft`), prompts/list, prompts/get
// (`entrevista` e `draft-content`). O Claude Code atual sonda antes `server/discover`
// (protocolo novo); "method not found" faz ele cair para o initialize (visto no spike).

import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Connector } from '../connector';
import { DraftingError, type ContentDrafting } from '../contentDrafting';
import { bearer, HttpError, readJson, sendJson } from '../http';
import type { Delivery } from './link';
import * as T from './text';

const MAX_BODY = 256 * 1024;
const MAX_REPLY = 20_000;
const SESSION_RE = /^[\x21-\x7e]{1,128}$/;

interface RpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: Record<string, unknown> | undefined;
}

type RpcResponse = Record<string, unknown> | null;

const rpcResult = (id: unknown, result: unknown) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const textResult = (text: string, isError = false) => ({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) });

/** Ganchos do app: limite de tentativas com token inválido e o portão de acesso do dono do token. */
export interface McpGuards {
  /** Segundos de espera se este cliente passou do limite de credenciais inválidas (0 = pode tentar). */
  blockedFor(req: IncomingMessage): number;
  /** Um token inválido foi apresentado. */
  failed(req: IncomingMessage): void;
  /** Lança HttpError (403) se a conta do dono do token não pode mais usar o site. */
  gate(userId: string): Promise<void>;
}

export function createMcpHandler(connector: Connector, guards?: McpGuards, drafting?: ContentDrafting) {
  return async function handleMcp(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' });
      res.end();
      return;
    }
    const token = bearer(req);
    if (token && guards && !connector.known(token)) {
      const wait = guards.blockedFor(req);
      if (wait) {
        sendJson(res, 429, rpcError(null, -32002, 'Too many requests with invalid tokens. Try again later.'), { 'Retry-After': String(wait) });
        return;
      }
    }
    const userId = token ? await connector.authenticate(token) : null;
    if (!userId) {
      if (token) guards?.failed(req);
      sendJson(res, 401, rpcError(null, -32001, 'Unauthorized: invalid or missing Interview Lab connector token.'), {
        'WWW-Authenticate': 'Bearer realm="interview-lab"',
      });
      return;
    }
    if (guards) {
      try {
        await guards.gate(userId);
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        sendJson(res, 403, rpcError(null, -32003, `Forbidden: this Interview Lab account cannot use the site right now (${e.code ?? 'access denied'}).`));
        return;
      }
    }

    let body: unknown;
    try {
      body = await readJson(req, MAX_BODY);
    } catch (e) {
      if (e instanceof HttpError && e.status === 413) sendJson(res, 413, rpcError(null, -32600, 'Request too large'));
      else sendJson(res, 400, rpcError(null, -32700, 'Parse error'));
      return;
    }

    /** content_next_import / content_submit_draft: refused while a call is in progress (the call's agent must not leave its loop). */
    const draftingTool = async (d: ContentDrafting, name: string, args: Record<string, unknown>) => {
      const live = connector.link(userId).adapter;
      if (live && !live.closed) return textResult(T.DRAFT_DURING_CALL, true);
      const importId = args.importId === undefined || args.importId === null ? undefined : String(args.importId);
      try {
        if (name === T.NEXT_TOOL_NAME) {
          const next = await d.next(userId, importId);
          return textResult(next ? next.brief : T.DRAFT_NONE_WAITING);
        }
        if (!importId) return textResult(T.draftRejected('"importId" is required.'), true);
        if (args.draft === undefined) return textResult(T.draftRejected('"draft" is required.'), true);
        const r = await d.submit(userId, importId, args.draft, args.uncertain, 'mcp');
        console.log(`[mcp ${userId}] rascunho recebido para a importação ${importId}`);
        return textResult(T.draftSaved(importId, r.warnings));
      } catch (e) {
        if (!(e instanceof DraftingError)) throw e;
        return textResult(name === T.SUBMIT_TOOL_NAME && e.status === 400 ? T.draftRejected(e.message) : e.message, true);
      }
    };

    const rawSession = req.headers['mcp-session-id'];
    const session = typeof rawSession === 'string' && SESSION_RE.test(rawSession) ? rawSession : 'anon';
    const link = connector.link(userId);
    const headers: Record<string, string> = {};

    /** Uma mensagem JSON-RPC. Devolve a resposta (null para notificações) e, se houver, quem desfaz a entrega. */
    const handle = async (msg: RpcMessage): Promise<{ out: RpcResponse; revert?: () => void }> => {
      if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
        return { out: rpcError(msg?.id, -32600, 'Invalid Request') };
      }
      const { id, method } = msg;
      const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
      const isNotification = id === undefined || id === null;
      if (isNotification) return { out: null };

      switch (method) {
        case 'initialize': {
          headers['Mcp-Session-Id'] = randomUUID();
          const pv = typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18';
          return {
            out: rpcResult(id, {
              protocolVersion: pv,
              capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
              serverInfo: { name: connector.serverName, title: 'Interview Lab', version: T.SERVER_VERSION },
              instructions: T.INSTRUCTIONS,
            }),
          };
        }
        case 'ping':
          return { out: rpcResult(id, {}) };
        case 'tools/list':
          return { out: rpcResult(id, { tools: drafting ? [T.TOOL, T.NEXT_TOOL, T.SUBMIT_TOOL] : [T.TOOL] }) };
        case 'prompts/list':
          return { out: rpcResult(id, { prompts: drafting ? [T.PROMPT, T.DRAFT_PROMPT] : [T.PROMPT] }) };
        case 'prompts/get': {
          if (drafting && params.name === T.DRAFT_PROMPT_NAME) {
            return {
              out: rpcResult(id, {
                description: T.DRAFT_PROMPT.description,
                messages: [{ role: 'user', content: { type: 'text', text: T.DRAFT_PROMPT_TEXT } }],
              }),
            };
          }
          if (params.name !== T.PROMPT_NAME) return { out: rpcError(id, -32602, `Unknown prompt: ${String(params.name)}`) };
          link.claim(session);
          return {
            out: rpcResult(id, {
              description: T.PROMPT.description,
              messages: [{ role: 'user', content: { type: 'text', text: T.PROMPT_TEXT } }],
            }),
          };
        }
        case 'tools/call': {
          const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
          if (drafting && (params.name === T.NEXT_TOOL_NAME || params.name === T.SUBMIT_TOOL_NAME)) {
            return { out: rpcResult(id, await draftingTool(drafting, String(params.name), args)) };
          }
          if (params.name !== T.TOOL_NAME) {
            return { out: rpcResult(id, textResult(`Unknown tool: ${String(params.name)}. Use only ${T.TOOL_NAME}.`, true)) };
          }
          let reply: string | undefined;
          if (args.reply !== undefined && args.reply !== null) {
            if (typeof args.reply === 'string') reply = args.reply;
            else if (typeof args.reply === 'object') reply = JSON.stringify(args.reply);
            else return { out: rpcResult(id, textResult('"reply" must be a string with your JSON reply object.', true)) };
            reply = reply.trim().slice(0, MAX_REPLY) || undefined;
          }
          const d: Delivery = await link.turn(reply, session, (cb) =>
            res.on('close', () => {
              if (!res.writableEnded) cb();
            }),
          );
          return { out: rpcResult(id, textResult(d.text)), revert: d.revert };
        }
        default:
          return { out: rpcError(id, -32601, `Method not found: ${method}`) };
      }
    };

    try {
      const batch = Array.isArray(body);
      const msgs = (batch ? body : [body]) as RpcMessage[];
      if (!msgs.length) {
        sendJson(res, 400, rpcError(null, -32600, 'Invalid Request'));
        return;
      }
      const outs: RpcResponse[] = [];
      const reverts: (() => void)[] = [];
      for (const m of msgs) {
        const { out, revert } = await handle(m);
        if (out) outs.push(out);
        if (revert) reverts.push(revert);
      }
      if (!outs.length) {
        res.writeHead(202, headers);
        res.end();
        return;
      }
      // A resposta só conta como entregue se ainda há para onde mandá-la.
      if (res.destroyed || res.writableEnded) {
        for (const r of reverts) r();
        return;
      }
      sendJson(res, 200, batch ? outs : outs[0], headers);
    } catch (e) {
      console.log(`[mcp ${userId}] erro interno: ${(e as Error).message}`);
      sendJson(res, 500, rpcError(null, -32603, 'Internal error'));
    }
  };
}
