# Whisper no navegador (whisper.cpp → WebAssembly)

Binding próprio (`binding.cpp`, exports C, sem embind nem `eval`/`new Function`, por causa da CSP) que
espelha o `/inference` do whisper-server usado em `src/core/voice/whisper.ts`. Ainda não ligado no app.

- `version.json`: versão servida, whisper.cpp (tag e commit), emsdk, pool de threads, modelos (revisão
  do Hugging Face, sha256, bytes). Mudou algo aqui ou nas fontes? Suba `version` (o caminho servido tem
  cache imutável) e atualize `sourcesSha256` (o `npm test` diz o valor novo).
- `build.sh`: roda dentro da imagem `emscripten/emsdk` (estágio `whisper-wasm` do `Dockerfile`).
- `whisper.cpp-optional-pthread.patch`: deixa o `-pthread` do whisper.cpp opcional (variante `st`).
- Invólucro tipado e caminhos: `src/shared/whisperWasm.ts`.

Saída servida em `/voice-assets/whisper/`:

    wasm/<versão>/mt/whisper-wasm.{mjs,wasm}     pthreads (precisa de COOP/COEP), até `poolSize` threads
    wasm/<versão>/st/whisper-wasm.{mjs,wasm}     uma thread (também carrega no Node, para o teste)
    models/<revisão-hf>/ggml-{small,base}-q5_1.bin

Local (Docker): `npm run voice-assets:whisper` → `models/voice-assets/whisper` (ignorado pelo git).
Teste do binding: `npm run test:whisper-wasm` (precisa do passo anterior; ~15 s, fora do `npm test`).
`fixtures/jfk.wav` é `samples/jfk.wav` do whisper.cpp (discurso de J. F. Kennedy, domínio público).
