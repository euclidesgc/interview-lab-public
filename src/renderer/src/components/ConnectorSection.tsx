// Conector de IA (versão web): o aluno liga o próprio agente de IA (testado com o Claude Code) ao Interview Lab por um conector
// MCP. Aqui ele gera o token (mostrado uma vez só), copia o comando e vê o status do agente ao vivo.
// O estado (`phase`) vem calculado do servidor; aqui só viram textos, cada um com o passo seguinte.

import { useState } from 'react';
import type { ConnectorStatus, ConnectorTokenResult } from '../../../shared/types';
import { setConnectorStatus, useConnector } from '../connector';
import { PUBLIC_REPO_URL } from '../localRunTip';
import { Icon } from './Icon';

function hhmm(iso: string | null): string {
  return iso ? new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : '';
}

export function connectorPill(s: ConnectorStatus | null): { text: string; tone: 'ok' | 'warn' | 'neutral' } {
  if (!s) return { text: 'Verificando…', tone: 'neutral' };
  switch (s.phase) {
    case 'none':
      return { text: 'Nunca conectado', tone: 'warn' };
    case 'pending':
      return { text: 'Aguardando o seu agente', tone: 'neutral' };
    case 'rejected':
      return { text: 'Token recusado', tone: 'warn' };
    case 'ready':
      return { text: 'Conectado', tone: 'ok' };
    case 'live':
      return { text: 'Agente na chamada', tone: 'ok' };
  }
}

/** O que está acontecendo e o passo seguinte, em uma frase cada. */
function phaseText(s: ConnectorStatus, created: boolean): { now: string; next: string } {
  switch (s.phase) {
    case 'none':
      return {
        now: 'O seu agente de IA ainda não foi ligado ao Interview Lab.',
        next: 'Gere o token abaixo e configure o seu agente com ele (no Claude Code, é só rodar o comando que vai aparecer).',
      };
    case 'pending':
      return {
        now: created
          ? 'O token foi gerado; falta o seu agente de IA se conectar com ele.'
          : 'O token existe, mas o Interview Lab ainda não viu o seu agente de IA se conectar com ele (desde a última atualização do site).',
        next: created
          ? 'Configure o seu agente (no Claude Code, rode o comando abaixo) e abra uma conversa nova nele: este selo muda quando ele se conectar.'
          : 'Se você já configurou o agente, é só abrir uma conversa nova nele; se não configurou ou perdeu o token, gere um novo.',
      };
    case 'rejected':
      return {
        now: `Às ${hhmm(s.rejectedAt)}, o seu agente de IA tentou se conectar com um token antigo, que não vale mais.`,
        next: 'Gere um novo token e atualize o seu agente com ele (no Claude Code, o comando que aparecer troca o conector antigo pelo novo).',
      };
    case 'ready':
      return {
        now: `O seu agente de IA se conectou com o token atual${s.lastAuthAt ? ` às ${hhmm(s.lastAuthAt)}` : ''}.`,
        next: `Clique em Entrar na chamada e, numa conversa nova do seu agente, use o prompt entrevista (no Claude Code: ${s.slashCommand}).`,
      };
    case 'live':
      return {
        now: 'O seu agente de IA está ligado ao Interview Lab agora.',
        next: 'É só seguir a chamada; se ela não estiver aberta, clique em Entrar na chamada.',
      };
  }
}

function CopyLine({ text, label, title }: { text: string; label: string; title?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Sem permissão para a área de transferência: o texto pode ser selecionado à mão.
    }
  };
  const line = (
    <div className="copy-line">
      <code aria-label={label}>{text}</code>
      <button className="btn btn--outline" onClick={() => void copy()}>
        <Icon name={copied ? 'check' : 'copy'} size={18} />
        {copied ? 'Copiado' : 'Copiar'}
      </button>
    </div>
  );
  if (!title) return line;
  return (
    <div className="connector__field">
      <span className="connector__label">{title}</span>
      {line}
    </div>
  );
}

export function ConnectorSection({ compact = false }: { compact?: boolean }) {
  const st = useConnector();
  const [created, setCreated] = useState<ConnectorTokenResult | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pill = connectorPill(st);
  const Title = compact ? 'h2' : 'h1';

  const generate = async () => {
    setConfirming(false);
    setBusy(true);
    setError(null);
    try {
      const r = await window.api.web!.connector.createToken();
      setCreated(r);
      setConnectorStatus(r.status);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const slash = st?.slashCommand ?? '/mcp__interview-lab__entrevista';
  const name = st?.serverName ?? 'interview-lab';
  const text = st ? phaseText(st, Boolean(created)) : null;

  return (
    <section className={`connector${compact ? ' connector--compact' : ''}`} aria-labelledby="connector-title">
      <header className="connector__head">
        <Title id="connector-title">Conector de IA</Title>
        <span className={`status-pill status-pill--${pill.tone}`} role="status" data-phase={st?.phase}>
          {pill.text}
        </span>
      </header>
      <p className={compact ? 'hint' : 'lead'}>
        Quem entrevista é o seu próprio agente de IA: qualquer um compatível com MCP (o testado é o Claude Code). Para ele
        conduzir a chamada, o site precisa desta ligação: um conector MCP com um token só seu. A sua conta de IA não passa
        pelo nosso servidor.
      </p>
      {text && (
        <div className={`connector__state connector__state--${st!.phase}`} aria-live="polite">
          <p>{text.now}</p>
          <p>
            <strong>Próximo passo:</strong> {text.next}
          </p>
        </div>
      )}

      <ol className="connector__steps">
        <li>
          <p>
            <strong>Uma vez só:</strong>{' '}
            {created
              ? 'configure o seu agente com o token abaixo. No Claude Code, é só rodar este comando no terminal.'
              : st?.hasToken
                ? 'o token aparece só no momento em que é gerado (o Interview Lab guarda apenas uma impressão dele). Para ver o token, o endereço e o comando de novo, gere outro token.'
                : 'gere o seu token e configure o seu agente com ele (no Claude Code, rode o comando que vai aparecer aqui).'}
          </p>
          {created && (
            <>
              <CopyLine text={created.command} label="Comando para conectar o Claude Code" title="Claude Code: comando para o terminal" />
              <p className="hint">
                Pode rodar mais de uma vez: ele tira qualquer conector chamado <code>{name}</code> (o desta pasta, inclusive
                o do <code>.mcp.json</code>, e o do seu usuário) e adiciona o certo, valendo em todas as pastas. Se o Claude
                Code de outra pasta ainda usar um conector antigo, rode o comando também nela.
              </p>
              <div className="connector__manual">
                <p className="hint">
                  Outro agente (Codex, Gemini CLI, Cursor…) ou prefere ajustar à mão? Cadastre um servidor MCP com o nome{' '}
                  <code>{name}</code>, o tipo <code>http</code>, o endereço abaixo e o cabeçalho <code>Authorization: Bearer</code>{' '}
                  seguido do token. Deixe o tempo limite de cada chamada de ferramenta em pelo menos 60 segundos (o ideal
                  são alguns minutos).{' '}
                  <a href={`${PUBLIC_REPO_URL}#conectar-o-seu-agente-de-ia`} target="_blank" rel="noreferrer">
                    Exemplos no README
                  </a>
                  .
                </p>
                <CopyLine text={created.mcpUrl} label="Endereço do MCP" title="Endereço do MCP" />
                <CopyLine text={created.token} label="Token do conector" title="Token" />
              </div>
              <p className="hint connector__once">
                O token aparece só agora: o Interview Lab guarda apenas uma impressão dele. Se perder o comando, gere outro.
              </p>
            </>
          )}
          <div className="connector__actions">
            {!confirming && (
              <button
                className={`btn ${st?.hasToken && st.phase !== 'rejected' ? 'btn--outline' : 'btn--primary'}`}
                disabled={busy || !st}
                onClick={() => (st?.hasToken ? setConfirming(true) : void generate())}
              >
                <Icon name="plug" size={18} />
                {busy ? 'Gerando…' : st?.hasToken ? 'Gerar novo token' : 'Gerar token'}
              </button>
            )}
            {confirming && (
              <span className="connector__confirm" role="alert">
                O token atual para de funcionar na hora.
                <button className="btn btn--primary" onClick={() => void generate()}>
                  Gerar novo token
                </button>
                <button className="btn btn--ghost" onClick={() => setConfirming(false)}>
                  Cancelar
                </button>
              </span>
            )}
          </div>
        </li>
        <li>
          <p>
            <strong>A cada entrevista:</strong> clique em <em>Entrar na chamada</em> aqui no site, abra uma conversa nova no
            seu agente e use o prompt <code>entrevista</code> do conector. No Claude Code, digite:
          </p>
          <CopyLine text={slash} label="Comando que começa a entrevista no Claude Code" />
        </li>
        {!compact && (
          <li>
            <p>
              No Claude Code, quando ele pedir permissão para usar a ferramenta <code>interview_turn</code>, escolha a opção de
              sempre permitir; senão ele pergunta a cada fala. Recomendado: <code>claude --model sonnet</code>.
            </p>
          </li>
        )}
      </ol>
      {error && <p className="notice notice--error">{error}</p>}
    </section>
  );
}
