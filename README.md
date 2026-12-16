# Interview Lab

Simulador de entrevistas de emprego em inglês, por voz, com uma entrevistadora 3D e um coach que
ajuda em português. Quem conduz a entrevista é o seu próprio agente de IA, ligado ao app por um
conector MCP. Tudo roda na sua máquina.

![Chamada com a entrevistadora 3D](docs/images/call.webp)

## O que você precisa

- [Docker](https://docs.docker.com/get-docker/) (ou Colima) e `git`;
- um agente de IA compatível com MCP, instalado e logado (o testado é o
  [Claude Code](https://claude.com/claude-code); veja [Conectar o seu agente de IA](#conectar-o-seu-agente-de-ia));
- Chrome ou Edge, com microfone (sem microfone, dá para responder digitando).

## Baixar e rodar

1. Baixe o código:

   ```bash
   git clone https://github.com/euclidesgc/interview-lab-public.git
   ```

2. Monte a imagem (a primeira vez demora: compila o Whisper e baixa os modelos de voz):

   ```bash
   cd interview-lab-public && docker build -t interview-lab .
   ```

3. Suba o servidor (os dados ficam no volume `interview-lab-data`):

   ```bash
   docker run --rm -p 127.0.0.1:8790:8787 -v interview-lab-data:/data -e NODE_ENV=development -e IL_DEV_AUTH=1 -e IL_PUBLIC_URL=http://localhost:8790 interview-lab
   ```

4. Abra **http://localhost:8790**. Você entra direto, com um usuário local só seu.

## Conectar o seu agente de IA

Qualquer agente de IA que fale MCP pode conduzir a entrevista. Ele se conecta ao endereço
**`http://localhost:8790/mcp`** e precisa de:

- **MCP por HTTP** (o transporte "streamable HTTP"; não serve agente que só roda servidores locais
  por `stdio`);
- **cabeçalho `Authorization` próprio**: o app sempre pede `Authorization: Bearer <token>`, inclusive
  na sua máquina. O token sai em **Configurações › Conector de IA › Gerar token**;
- **prompts MCP**, de preferência: a entrevista começa pelo prompt `entrevista` do conector. Se o seu
  agente não mostra prompts MCP, cole na conversa o texto abaixo (é o que o prompt envia):

  ```text
  Start the Interview Lab call now. You are the interviewer. Call the interview_turn tool (Interview Lab MCP server) with no arguments (load it first if your client defers it) and follow the instructions it returns. Answer every message by calling it again with your JSON reply in "reply", and keep looping until it says the interview is over. Write nothing outside the tool calls and use no other tools during the call.
  ```

- **tempo limite de pelo menos 60 segundos por chamada de ferramenta** (o ideal são alguns
  minutos): a ferramenta `interview_turn` fica esperando você falar, até uns 40 segundos por vez.

Gerar outro token invalida o anterior: atualize o agente com o novo. Deixe o agente aberto durante a
chamada (fechá-lo derruba a entrevista) e use uma sessão nova dele para cada entrevista.

### Claude Code (testado)

1. No app, abra **Configurações › Conector de IA** e clique em **Gerar token**.
2. Rode no terminal o comando que aparece. Ele adiciona o conector **`interview-lab-local`** ao
   Claude Code e pode ser repetido.
3. Abra uma sessão **nova** do Claude Code e, se ele pedir, **sempre permita** a ferramenta
   `interview_turn`.
4. No app, clique em **Entrar na chamada**; no Claude Code, digite:

   ```text
   /mcp__interview-lab-local__entrevista
   ```

### Outros agentes (não testados)

<details>
<summary>Codex CLI, Gemini CLI e Cursor</summary>

Os exemplos abaixo seguem a documentação de cada agente, mas **não foram testados** com o Interview
Lab. Troque `SEU_TOKEN` pelo token gerado no app (ou guarde-o na variável de ambiente indicada).
Depois, no app, clique em **Entrar na chamada** e comece a entrevista no agente pelo prompt
`entrevista` (ou colando o texto acima).

**Codex CLI** (OpenAI), em `~/.codex/config.toml`. O token vai na variável de ambiente
`INTERVIEW_LAB_TOKEN` (`export INTERVIEW_LAB_TOKEN=SEU_TOKEN` antes de abrir o Codex). O Codex não
mostra prompts MCP: comece a entrevista colando o texto acima.

```toml
[mcp_servers.interview-lab-local]
url = "http://localhost:8790/mcp"
bearer_token_env_var = "INTERVIEW_LAB_TOKEN"
tool_timeout_sec = 600
```

**Gemini CLI** (Google), em `~/.gemini/settings.json`. Use `httpUrl` (o `url` é para SSE). O
`timeout` é em milissegundos. O prompt aparece como comando de barra (`/entrevista`).

```json
{
  "mcpServers": {
    "interview-lab-local": {
      "httpUrl": "http://localhost:8790/mcp",
      "headers": { "Authorization": "Bearer SEU_TOKEN" },
      "timeout": 600000
    }
  }
}
```

**Cursor**, em `~/.cursor/mcp.json` (ou `.cursor/mcp.json` no projeto). Estas chaves vêm da
documentação encontrada em dezembro de 2026 e podem ter mudado. Não está claro como chamar o prompt
`entrevista` no Cursor (se não achar, cole o texto acima), nem se dá para mudar o tempo limite de uma
chamada de ferramenta: se a entrevista cair durante os silêncios, é esse limite.

```json
{
  "mcpServers": {
    "interview-lab-local": {
      "url": "http://localhost:8790/mcp",
      "headers": { "Authorization": "Bearer SEU_TOKEN" }
    }
  }
}
```

</details>

## Problemas comuns

- **"Aguardando seu agente de IA…" não sai disso**: o agente foi aberto antes de o conector ser
  configurado. Abra uma sessão nova do agente e comece a entrevista de novo.
- **"Token recusado"**: você gerou outro token depois. Atualize o agente com o token novo (no
  Claude Code, rode o comando novo que aparece em Configurações).
- **O comando `/mcp__interview-lab-local__entrevista` não aparece** (Claude Code): confira com
  `claude mcp list` se o `interview-lab-local` está lá e se o servidor (`docker run`) está no ar.
- **A entrevista cai depois de uns segundos de silêncio**: o tempo limite do agente para uma chamada
  de ferramenta está curto. Aumente para alguns minutos (veja os exemplos acima).
- **Microfone não funciona**: permita o microfone para `localhost` no navegador (Chrome ou Edge).
- **Porta 8790 ocupada**: troque `8790` por outra porta no `-p` e no `IL_PUBLIC_URL` do `docker run` (e abra o endereço com a porta nova).
- **Travou na entrevista?** Fale em português ("me ajuda", "não entendi"): o coach ajuda e a
  entrevista continua.

## Créditos

Avatares, modelos de voz e bibliotecas de terceiros, com as licenças: [docs/creditos.md](docs/creditos.md).
