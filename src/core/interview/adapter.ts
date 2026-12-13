// O "cérebro" da conversa visto pelo motor (engine.ts). Na versão web é o McpAdapter
// (src/server/mcp/link.ts): o agente de IA do próprio aluno, ligado ao nosso endpoint MCP.
// Nos testes, um falso. (O adaptador do desktop, que rodava o `claude -p` local em stream-json,
// saiu junto com o Electron; está no histórico do git, em src/main/interview/claudeSession.ts.)

/** O que o motor precisa de um "cérebro" de conversa. Permite trocar por um falso nos testes. */
export interface ConversationAdapter {
  /**
   * Manda um turno e devolve o texto final da resposta. Rejeita com ConversationError.
   * `context`: o pacote de contexto do bloco (`<context block="…">`), entregue ANTES da mensagem e
   * nunca guardado no histórico (uma retomada reenvia só o pacote atual, src/core/interview/context.ts).
   */
  send(text: string, context?: string | null): Promise<string>;
  /** Encerra a conversa. Pode ser chamado mais de uma vez. */
  close(): void;
  /** Chamado se a conversa cair sem `close()` (o agente sumiu, o token foi trocado...). */
  onUnexpectedExit(cb: (message: string) => void): void;
}

/** Erro com mensagem pronta para o aluno (pt-BR). */
export class ConversationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConversationError';
  }
}

/** What a resumed conversation (another agent taking over) needs from the engine. */
export interface ResumeHooks {
  /** The pack of the block in progress; the engine counts it as delivered (it is not sent again). */
  currentPack(): string | null;
}
