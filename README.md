# Interview Lab

Simulador de entrevistas de emprego em inglês, por voz, com uma entrevistadora 3D e um coach que
ajuda em português. Quem conduz a entrevista é o seu próprio Claude Code, ligado ao app por um
conector MCP. Tudo roda na sua máquina.

![Chamada com a entrevistadora 3D](docs/images/call.webp)

## O que você precisa

- [Docker](https://docs.docker.com/get-docker/) (ou Colima) e `git`;
- [Claude Code](https://claude.com/claude-code) instalado e logado;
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

## Conectar o Claude Code

1. No app, abra **Configurações › Conector de IA** e clique em **Gerar token**.
2. Rode no terminal o comando que aparece. Ele adiciona o conector **`interview-lab-local`** ao
   Claude Code e pode ser repetido; gerar outro token invalida o anterior.
3. Abra uma sessão **nova** do Claude Code e, se ele pedir, **sempre permita** a ferramenta
   `interview_turn`.
4. No app, clique em **Entrar na chamada**; no Claude Code, digite:

   ```text
   /mcp__interview-lab-local__entrevista
   ```

Deixe o Claude Code aberto durante a chamada: fechá-lo derruba a entrevista. Para outra entrevista,
abra uma sessão nova do Claude Code e rode o comando de novo.

## Problemas comuns

- **"Aguardando seu agente de IA…" não sai disso**: o Claude Code foi aberto antes do comando do
  conector. Abra uma sessão nova e digite o comando de barra de novo.
- **"Token recusado"**: você gerou outro token depois. Rode o comando novo que aparece em
  Configurações.
- **O comando `/mcp__interview-lab-local__entrevista` não aparece**: confira com `claude mcp list`
  se o `interview-lab-local` está lá e se o servidor (`docker run`) está no ar.
- **Microfone não funciona**: permita o microfone para `localhost` no navegador (Chrome ou Edge).
- **Porta 8790 ocupada**: troque `8790` por outra porta no `-p` e no `IL_PUBLIC_URL` do `docker run` (e abra o endereço com a porta nova).
- **Travou na entrevista?** Fale em português ("me ajuda", "não entendi"): o coach ajuda e a
  entrevista continua.

## Créditos

Avatares, modelos de voz e bibliotecas de terceiros, com as licenças: [docs/creditos.md](docs/creditos.md).
