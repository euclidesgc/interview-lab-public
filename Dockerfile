# Interview Lab (versão web): um container só com a SPA, o motor da entrevista, o endpoint MCP,
# o STT (whisper.cpp) e o TTS (Kokoro + espeak-ng para a coach em pt-BR).
#
# Build:   docker build -t interview-lab --build-arg WHISPER_MODEL=small-q5_1 .
# Modelos: WHISPER_MODEL = small-q5_1 (padrão) | base-q5_1 | large-v3-turbo-q5_0
#
# Tudo o que é baixado aqui está fixado: a imagem base pelo digest (índice multi-arquitetura, serve
# para amd64 e arm64), o whisper.cpp pela tag e pelo commit, e os modelos do Hugging Face pelo commit
# do repositório e pelo sha256 de cada arquivo. Feito para o builder clássico (sem BuildKit).

ARG NODE_IMAGE=node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
# Emscripten para o Whisper do navegador (índice multi-arquitetura; a versão está em wasm/whisper/version.json).
ARG EMSDK_IMAGE=emscripten/emsdk:4.0.20@sha256:460fff8f8ac87e11b16447fbd66538a686eafa0e4fb977aa0989ed19fe2079f7

# -----------------------------------------------------------------------------------------------
# 0. Whisper do navegador: whisper.cpp + wasm/whisper/binding.cpp em WebAssembly, variantes mt
#    (pthreads, precisa de COOP/COEP) e st (uma thread). Saída independe da arquitetura do build.
#    Vem primeiro para `npm run voice-assets:whisper` construir só este estágio (--target whisper-wasm).
#    Versão, tag/commit do whisper.cpp e emsdk: wasm/whisper/version.json (conferidos pelo build.sh).
FROM ${EMSDK_IMAGE} AS whisper-wasm
COPY wasm/whisper/version.json wasm/whisper/build.sh wasm/whisper/CMakeLists.txt wasm/whisper/binding.cpp \
     wasm/whisper/whisper.cpp-optional-pthread.patch /src/wasm/whisper/
RUN /src/wasm/whisper/build.sh /out/whisper/wasm

# -----------------------------------------------------------------------------------------------
# 1. whisper-server (whisper.cpp), só CPU, binário estático (fora a libgomp, copiada ao lado).
#    GGML_NATIVE=OFF para a imagem não depender da CPU de quem fez o build. Base de instruções:
#    - arm64: armv8.2-a + dotprod + fp16 (Ampere Altra/Oracle, Graviton 2+, Apple, Raspberry Pi 5);
#    - amd64: AVX2 + FMA + F16C (qualquer x86 de servidor dos últimos ~10 anos), sem AVX-512.
#    (GGML_CPU_ALL_VARIANTS não compila no GCC 12 do bookworm: ele não conhece armv9.2-a.)
FROM ${NODE_IMAGE} AS whisper-build
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential cmake git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ARG WHISPER_CPP_TAG=v1.9.6
ARG WHISPER_CPP_COMMIT=96ec4d9823e9d0211944172da35f9f29134af990
ARG WHISPER_ARM_ARCH=armv8.2-a+dotprod+fp16
RUN git clone --depth 1 --branch "${WHISPER_CPP_TAG}" https://github.com/ggml-org/whisper.cpp /src/whisper.cpp \
 && cd /src/whisper.cpp \
 && test "$(git rev-parse HEAD)" = "${WHISPER_CPP_COMMIT}"
WORKDIR /src/whisper.cpp
RUN set -eu; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in \
      arm64) cpu="-DGGML_CPU_ARM_ARCH=${WHISPER_ARM_ARCH}" ;; \
      amd64) cpu="-DGGML_AVX=ON -DGGML_AVX2=ON -DGGML_FMA=ON -DGGML_F16C=ON -DGGML_AVX512=OFF" ;; \
      *) echo "Arquitetura sem suporte: $arch" >&2; exit 1 ;; \
    esac; \
    cmake -B build \
      -DCMAKE_BUILD_TYPE=Release \
      -DBUILD_SHARED_LIBS=OFF \
      -DCMAKE_BUILD_WITH_INSTALL_RPATH=ON \
      '-DCMAKE_INSTALL_RPATH=$ORIGIN' \
      -DGGML_NATIVE=OFF $cpu \
      -DGGML_OPENMP=ON \
      -DGGML_BLAS=OFF \
      -DWHISPER_BUILD_TESTS=OFF \
      -DWHISPER_BUILD_EXAMPLES=ON \
      -DWHISPER_BUILD_SERVER=ON \
      -DWHISPER_SDL2=OFF \
      -DWHISPER_CURL=OFF; \
    cmake --build build --config Release -j"$(nproc)" --target whisper-server; \
    mkdir -p /opt/whisper/bin; \
    cp build/bin/whisper-server /opt/whisper/bin/; \
    cp -L "$(find /usr/lib -name 'libgomp.so.1' | head -n1)" /opt/whisper/bin/libgomp.so.1; \
    ls -la /opt/whisper/bin

# -----------------------------------------------------------------------------------------------
# 2. Modelos (Hugging Face), conferidos pelo sha256.
#    Os modelos do Whisper que o navegador baixa ficam em /models/voice-assets/whisper/models/<revisão>/;
#    se o modelo do servidor (WHISPER_MODEL) for um deles, /models/whisper aponta para o mesmo arquivo
#    (link simbólico relativo): uma cópia só na imagem.
FROM ${NODE_IMAGE} AS models
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ARG WHISPER_MODEL=small-q5_1
# Commits fixos dos repositórios no Hugging Face.
# (KOKORO_REV também está em scripts/voice-assets.mjs, que define o caminho em /voice-assets: mantenha igual.)
ARG KOKORO_REV=1939ad2a8e416c0acfeecc08a694d14ef25f2231
ARG WHISPER_REV=5359861c739e955e79d9a303bcbc70fb988958b1
# Modelos do Whisper servidos ao navegador (/voice-assets/whisper/models/<WHISPER_REV>/ggml-<nome>.bin).
# WHISPER_REV e os sha256 também estão em wasm/whisper/version.json: mantenha igual.
ARG WHISPER_WASM_MODELS="small-q5_1 base-q5_1"
WORKDIR /models
RUN set -eu; \
    k="https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/${KOKORO_REV}"; \
    d=/models/kokoro/onnx-community/Kokoro-82M-v1.0-ONNX; \
    w=/models/voice-assets/kokoro/${KOKORO_REV}; \
    wm=/models/voice-assets/whisper/models/${WHISPER_REV}; \
    mkdir -p "$d/onnx" /models/whisper "$w/onnx" "$wm"; \
    curl -fsSL --retry 3 -o "$d/config.json"               "$k/config.json"; \
    curl -fsSL --retry 3 -o "$d/tokenizer.json"            "$k/tokenizer.json"; \
    curl -fsSL --retry 3 -o "$d/tokenizer_config.json"     "$k/tokenizer_config.json"; \
    curl -fsSL --retry 3 -o "$d/onnx/model_quantized.onnx" "$k/onnx/model_quantized.onnx"; \
    for f in config.json tokenizer.json tokenizer_config.json onnx/model.onnx; do \
      curl -fsSL --retry 3 -o "$w/$f" "$k/$f"; \
    done; \
    wsha() { case "$1" in \
      small-q5_1)          echo ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb ;; \
      base-q5_1)           echo 422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898 ;; \
      large-v3-turbo-q5_0) echo 394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2 ;; \
      *) echo "Modelo do Whisper inválido: $1 (use small-q5_1, base-q5_1 ou large-v3-turbo-q5_0)" >&2; return 1 ;; \
    esac; }; \
    fetch_model() { \
      curl -fsSL --retry 3 -o "$2" "https://huggingface.co/ggerganov/whisper.cpp/resolve/${WHISPER_REV}/ggml-$1.bin"; \
      echo "$(wsha "$1")  $2" | sha256sum -c -; \
    }; \
    sha="$(wsha "${WHISPER_MODEL}")"; \
    for m in ${WHISPER_WASM_MODELS}; do wsha "$m" >/dev/null; fetch_model "$m" "$wm/ggml-$m.bin"; done; \
    if [ -f "$wm/ggml-${WHISPER_MODEL}.bin" ]; then \
      ln -s "../voice-assets/whisper/models/${WHISPER_REV}/ggml-${WHISPER_MODEL}.bin" "/models/whisper/ggml-${WHISPER_MODEL}.bin"; \
    else \
      fetch_model "${WHISPER_MODEL}" "/models/whisper/ggml-${WHISPER_MODEL}.bin"; \
    fi; \
    printf '%s\n' \
      "df34b4f930b23447cd4dc410fabfb42eb3f24e803e6c3f97d618fb359380a36f  $d/config.json" \
      "77a02c8e164413299b4b4c403b14f8e0e1c1b727db4d46a09d6327b861060a34  $d/tokenizer.json" \
      "be1cb066d6ef6b074b3f15e6a6dd21ac88ff3cdaedf325f0aaed686c70f75d20  $d/tokenizer_config.json" \
      "fbae9257e1e05ffc727e951ef9b9c98418e6d79f1c9b6b13bd59f5c9028a1478  $d/onnx/model_quantized.onnx" \
      "df34b4f930b23447cd4dc410fabfb42eb3f24e803e6c3f97d618fb359380a36f  $w/config.json" \
      "77a02c8e164413299b4b4c403b14f8e0e1c1b727db4d46a09d6327b861060a34  $w/tokenizer.json" \
      "be1cb066d6ef6b074b3f15e6a6dd21ac88ff3cdaedf325f0aaed686c70f75d20  $w/tokenizer_config.json" \
      "8fbea51ea711f2af382e88c833d9e288c6dc82ce5e98421ea61c058ce21a34cb  $w/onnx/model.onnx" \
      "$sha  /models/whisper/ggml-${WHISPER_MODEL}.bin" \
      | sha256sum -c -; \
    ln -s "ggml-${WHISPER_MODEL}.bin" /models/whisper/model.bin

# -----------------------------------------------------------------------------------------------
# 3. App: build da SPA e do servidor; depois só as dependências de produção.
FROM ${NODE_IMAGE} AS app-build
WORKDIR /app
# O onnxruntime-node baixaria os binários de CUDA no linux/x64: não precisamos (só CPU).
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip \
    npm_config_update_notifier=false \
    npm_config_fund=false \
    npm_config_audit=false
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json vite.web.config.mts vite.server.config.mts vite.plugins.ts ./
COPY src ./src
# src/shared/whisperWasm.ts lê a versão e os caminhos do Whisper do navegador daqui.
COPY wasm/whisper/version.json ./wasm/whisper/version.json
# Depois do build, só as dependências do servidor (yaml, transformers, kokoro-js, o onnxruntime-node e,
# para os dados, o driver do Postgres `pg` e o SDK do S3). Elas ficam fora do bundle do servidor: a
# imagem final precisa do `node_modules` daqui.
# O onnxruntime-node traz binários de todas as plataformas: fica só o da arquitetura desta imagem.
RUN npm run build \
 && npm prune --omit=dev \
 && case "$(dpkg --print-architecture)" in amd64) ort=x64 ;; arm64) ort=arm64 ;; *) exit 1 ;; esac \
 && test -f "node_modules/onnxruntime-node/bin/napi-v3/linux/$ort/onnxruntime_binding.node" \
 && find node_modules/onnxruntime-node/bin/napi-v3 -mindepth 2 -maxdepth 2 -type d ! -path "*/linux/$ort" -exec rm -rf {} + \
 && test -d node_modules/kokoro-js/voices \
 && test -f node_modules/pg/package.json \
 && test -f node_modules/@aws-sdk/client-s3/package.json

# -----------------------------------------------------------------------------------------------
# 4. Runtime.
FROM ${NODE_IMAGE} AS runtime
RUN apt-get update \
 && apt-get install -y --no-install-recommends espeak-ng ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=whisper-build /opt/whisper /opt/whisper
# Falha o build se faltar alguma biblioteca do whisper-server (ex.: libgomp).
RUN if ldd /opt/whisper/bin/whisper-server | grep -q 'not found'; then ldd /opt/whisper/bin/whisper-server; exit 1; fi
WORKDIR /app
COPY --from=app-build /app/package.json ./package.json
COPY --from=app-build /app/node_modules ./node_modules
COPY --from=app-build /app/out ./out
COPY content ./content
COPY assets ./assets
COPY --from=models /models /models
# Arquivos que o navegador baixa do nosso domínio (/voice-assets): o Kokoro fp32 veio do estágio dos
# modelos; aqui entram as vozes do app e o runtime do onnxruntime-web, copiados do node_modules (versões
# no caminho). O script também confere que o modelo está no caminho da revisão que ele espera.
COPY --from=whisper-wasm /out/whisper/wasm /models/voice-assets/whisper/wasm
COPY scripts/voice-assets.mjs ./scripts/voice-assets.mjs
RUN IL_VOICE_ASSETS_DIR=/models/voice-assets node scripts/voice-assets.mjs --skip-kokoro \
 && rm -rf scripts
# O perfil pessoal nunca entra na imagem (o .dockerignore já o exclui; aqui só conferimos).
RUN test ! -e content/perfil-aluno.yaml \
 && mkdir -p /data \
 && chown node:node /data
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    IL_DATA_DIR=/data \
    IL_CONTENT_DIR=/app/content \
    IL_ASSETS_DIR=/app/assets \
    IL_WEB_DIR=/app/out/web \
    IL_WHISPER_BIN=/opt/whisper/bin/whisper-server \
    IL_WHISPER_MODEL=/models/whisper/model.bin \
    IL_KOKORO_DIR=/models/kokoro \
    IL_VOICE_ASSETS_DIR=/models/voice-assets \
    IL_ESPEAK_BIN=espeak-ng
USER node
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "out/server/index.mjs"]
