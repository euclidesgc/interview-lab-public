# Desenvolvimento local

Voltar ao [README](../README.md). Aqui ficam os detalhes para quem quer desenvolver.

Requisitos: Node 24+, `whisper-server` (`brew install whisper-cpp`), `espeak-ng`
(`brew install espeak-ng`), Docker (só para os serviços locais e o `npm run test:postgres`) e os
modelos em `models/` (fora do git):

- `models/whisper/ggml-large-v3-turbo-q5_0.bin` (ou outro, apontado por `IL_WHISPER_MODEL`), de
  `huggingface.co/ggerganov/whisper.cpp`;
- `models/kokoro/onnx-community/Kokoro-82M-v1.0-ONNX/` com `config.json`, `tokenizer.json`,
  `tokenizer_config.json` e `onnx/model_quantized.onnx` (`IL_KOKORO_DIR`). O `Dockerfile` tem as URLs
  e os sha256.

- `models/voice-assets/` (`IL_VOICE_ASSETS_DIR`): o que o navegador baixa do nosso domínio em
  `/voice-assets/…` para falar sem o servidor (Kokoro fp32, ~310 MiB; vozes do app; runtime do
  onnxruntime-web). Os caminhos levam a versão (`kokoro/<revisão>/…`, `kokoro-voices/<versão>/…`,
  `ort/<versão>/…`), por isso o cache é imutável. Para montar a pasta (baixa o modelo conferindo o
  sha256 e copia o resto do `node_modules`; pode repetir à vontade):

```bash
npm run voice-assets
```

  Elenco e vozes: quem entrevista e quem é o coach saem de `src/shared/avatars.ts` (`Cast`, padrão Ember
  entrevistando como Angela Martin e Nova como o coach Miguel; Nova entrevistando é Michael Scott e Ember coach
  é Bia). A voz segue o papel e o gênero do avatar (`voiceFor`): entrevista em inglês `af_heart`/`am_michael`,
  coach em pt-BR `pf_dora`/`pm_alex`. O `POST /api/interview/start` aceita `cast` (`{ interviewer, coach }`).
  A fala de quem entrevista (inglês) sai do navegador quando ele tem WebGPU e o teste do aquecimento passa
  (Kokoro fp32 num Web Worker, `src/renderer/src/tts/`); senão, e em qualquer erro numa frase, do
  servidor. A da coach (pt-BR) usa o mesmo worker: o kokoro-js só fonemiza inglês, então o navegador
  pede os fonemas a `POST /api/voice/phonemes` (espeak-ng, o mesmo passo da síntese no servidor) e
  sintetiza com eles. Nesse passo, frases e termos em inglês dentro da fala da coach (entre aspas, a
  pergunta repetida em inglês, React, deploy...) são fonemizados em inglês e as siglas são soletradas
  (`src/core/voice/ptText.ts`). Só em desenvolvimento: `?ilTts=browser|server` (ou `VITE_IL_TTS`) força o caminho e
  `?ilTtsFault=load|probe|silent|nan|sentence|sentence-silent|phonemes` injeta uma falha para exercitar a reserva. Os tempos
  por frase saem no console (`[tts] …`) e em `window.__ilTtsTurns`.

  A transcrição da fala do aluno também roda no navegador: o Whisper em WebAssembly (whisper.cpp,
  `wasm/whisper/`) é carregado e testado no aquecimento (regras em `src/renderer/src/sttPolicy.ts`) e,
  se não passar ou falhar numa fala, a fala vai para o `whisper-server`. Só em desenvolvimento:
  `?ilStt=browser|server` força o caminho, `?ilSttModel=small|base` fixa o modelo e `?ilSttFault=…`
  injeta uma falha. Os arquivos do Whisper do navegador vão
  para `models/voice-assets/whisper/` com os mesmos bytes da imagem: o binário sai do estágio
  `whisper-wasm` do `Dockerfile` (precisa de Docker) e os modelos small e base vêm conferidos pelo
  sha256. O teste do binding usa esses arquivos:

```bash
npm run voice-assets:whisper
```

```bash
npm run test:whisper-wasm
```

```bash
npm install
npm run dev        # servidor em 127.0.0.1:8787 (login de dev) + interface em http://localhost:5180
npm run build      # out/web (SPA) + out/server (servidor e o processo do Kokoro)
npm start          # roda o build (em produção: NODE_ENV=production + as variáveis de src/server/config.ts)
npm test           # testes ponta a ponta sem serviço nenhum (servidor real, agente MCP falso, login central falso, voz se houver modelos)
npm run typecheck

npm run services:start   # Postgres 17 e Garage (S3) locais, em Docker
npm run test:postgres    # os mesmos fluxos com os dados no Postgres e os arquivos no S3 (precisa dos serviços no ar)
npm run services:env     # as variáveis para o .env.local usar os serviços locais
npm run services:stop    # derruba os serviços (os dados ficam nos volumes)
npm run services:reset   # derruba e apaga os volumes e as credenciais locais
```

- A gravação em vídeo também vem desligada em dev; para testar, ligue a opção em Configurações ›
  Sessão (no login de desenvolvimento ela fica em `data/users/dev/settings.json`).
- O usuário `dev` é administrador: a seção Administração aparece em Configurações, e o limite de
  duração do vídeo fica em `data/system-settings.json`.
- `npm run dev` sem `LOGIN_URL` no ambiente usa o login de desenvolvimento (`IL_DEV_AUTH=1`, usuário
  `dev`, sem tela de login) e guarda tudo em disco (`data/`). Acha os modelos em `models/` deste
  checkout (ou do checkout principal, num worktree). Ele carrega o `.env.local` da raiz (fora do
  git), se existir; o servidor em si nunca lê esse arquivo.
- **Dados no Postgres e no S3 em dev**: suba os serviços (`npm run services:start`) e cole no
  `.env.local` as linhas de `npm run services:env`. O `npm run dev` passa a guardar os dados neles,
  ainda com o login de desenvolvimento. A URL do banco e a chave do S3 só vão para o processo do
  servidor (o Vite não as recebe).
- **Serviços locais** (`docker-compose.dev.yml`, projeto `interview-lab-dev`): Postgres 17 em
  `127.0.0.1:54422` e o mesmo Garage da hospedagem (v2.5.0, um nó só) em `127.0.0.1:54421`, com o
  bucket `interview-lab`. Suba sempre pelos scripts do `package.json`: o compose não tem credencial
  nenhuma escrita. Na primeira subida, `scripts/dev-services.mjs` sorteia a senha do banco, a chave
  do S3 e o segredo interno do Garage e guarda em `~/.config/interview-lab/dev-services.env`
  (permissão 600, fora do repositório; outro caminho com `IL_DEV_SERVICES_ENV`). O arquivo fica na
  pasta do usuário porque os volumes do Docker são da máquina, e não de um checkout: todos os
  checkouts e worktrees usam as mesmas credenciais. Se o arquivo sumir e os volumes continuarem lá,
  `services:start` avisa e pede `npm run services:reset`. Onde o plugin `docker compose` não está
  instalado (colima só com o cliente `docker`), o script roda o compose de dentro da imagem
  `docker:cli`.
- `npm test` não fala com a internet nem precisa de Docker: os dados ficam em disco e o login
  central é o `src/server/dev/fake-login.mjs`, um login falso em memória.
- `npm run test:postgres` cria um banco e um bucket próprios a cada execução (e apaga os dois no
  fim). Além dos fluxos de armazenamento (subida, migrations, isolamento entre usuários, vídeo com
  `Range`, quedas do Postgres e do S3), ele sobe o servidor **em modo de produção de verdade**
  (`NODE_ENV=production`, login central falso, banco vazio e bucket já criado) e faz o caminho de um
  aluno do começo ao fim: é o ensaio do que se confere no navegador depois de publicar.
- Login central no navegador, sem o login de verdade: `npm run build && node src/server/dev/login-demo.mjs`
  sobe o login falso e o servidor apontando para ele (abra `http://localhost:8788`).
- Agente falso (sem gastar o seu agente de IA): gere o token na interface e rode
  `IL_MCP_URL=http://localhost:5180/mcp IL_MCP_TOKEN=il_… node src/server/dev/fake-agent.mjs`.
- O container em modo de teste local:

  ```bash
  docker build -t interview-lab .
  docker run --rm -p 127.0.0.1:8790:8787 -e NODE_ENV=development -e IL_DEV_AUTH=1 \
    -e IL_PUBLIC_URL=http://localhost:8790 interview-lab
  ```

---
