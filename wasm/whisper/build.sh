#!/usr/bin/env bash
# Builds whisper.cpp + binding.cpp to WebAssembly, two variants. Runs INSIDE the emscripten/emsdk
# image (Dockerfile stage `whisper-wasm`; for a local copy use `npm run voice-assets:whisper`).
#
#   wasm/whisper/build.sh <out-dir>
#
# Output: <out-dir>/<version>/{mt,st}/whisper-wasm.{mjs,wasm}   (version from version.json)
#   mt: pthreads + SIMD, ENVIRONMENT=web,worker (needs cross-origin isolation: COOP/COEP)
#   st: one thread + SIMD, ENVIRONMENT=web,worker,node (node only so the test can load these bytes)
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="${1:?usage: build.sh <out-dir>}"
WORK="${WW_WORK:-/tmp/ww}"

field() { node -p "require('$HERE/version.json').$1"; }
VERSION="$(field version)"
TAG="$(field whisperCpp.tag)"
COMMIT="$(field whisperCpp.commit)"
POOL="$(field poolSize)"
EMSDK="$(field emsdk)"

got_emcc="$(emcc --version | head -n1 | sed -E 's/.* ([0-9]+\.[0-9]+\.[0-9]+).*/\1/')"
[ "$got_emcc" = "$EMSDK" ] || { echo "emcc $got_emcc, version.json expects $EMSDK" >&2; exit 1; }

rm -rf "$WORK" && mkdir -p "$WORK"
git -c advice.detachedHead=false clone -q --depth 1 --branch "$TAG" https://github.com/ggml-org/whisper.cpp.git "$WORK/whisper.cpp"
got="$(git -C "$WORK/whisper.cpp" rev-parse HEAD)"
[ "$got" = "$COMMIT" ] || { echo "whisper.cpp at $got, expected $COMMIT" >&2; exit 1; }
# The root CMakeLists forces -pthread on every wasm object; the patch makes it optional (st variant).
git -C "$WORK/whisper.cpp" apply --verbose "$HERE/whisper.cpp-optional-pthread.patch"

build_variant() {
  local v="$1" pthreads envs
  if [ "$v" = mt ]; then pthreads=ON; envs=web,worker; else pthreads=OFF; envs=web,worker,node; fi
  local b="$WORK/build-$v"
  echo "== $v: whisper.cpp $TAG ($COMMIT), emsdk $EMSDK, ENVIRONMENT=$envs =="
  emcmake cmake -S "$HERE" -B "$b" -G 'Unix Makefiles' \
    -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_C_FLAGS='-msimd128' \
    -DCMAKE_CXX_FLAGS='-msimd128' \
    -DCMAKE_C_FLAGS_RELEASE='-O3 -DNDEBUG' \
    -DCMAKE_CXX_FLAGS_RELEASE='-O3 -DNDEBUG' \
    -DEMSCRIPTEN_SYSTEM_PROCESSOR=wasm32 \
    -DWHISPER_DIR="$WORK/whisper.cpp" \
    -DWW_PTHREADS=$pthreads -DWW_NO_PTHREAD=$([ $pthreads = ON ] && echo OFF || echo ON) \
    -DWW_POOL_SIZE="$POOL" -DWW_ENVIRONMENT="$envs" -DWW_VERSION="$VERSION" \
    -DBUILD_SHARED_LIBS=OFF \
    -DGGML_OPENMP=OFF -DGGML_NATIVE=OFF -DGGML_BLAS=OFF -DGGML_METAL=OFF \
    -DWHISPER_BUILD_EXAMPLES=OFF -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF \
    -DWHISPER_SDL2=OFF -DWHISPER_CURL=OFF >"$b.configure.log" 2>&1 \
    || { cat "$b.configure.log"; exit 1; }
  cmake --build "$b" --target whisper-wasm -j"$(nproc)" >"$b.build.log" 2>&1 \
    || { tail -n 60 "$b.build.log"; exit 1; }
  local dest="$OUT/$VERSION/$v"
  mkdir -p "$dest"
  cp "$b/whisper-wasm.mjs" "$b/whisper-wasm.wasm" "$dest/"
  # CSP: script-src 'self' 'wasm-unsafe-eval' (no eval / new Function / embind).
  if grep -nE '(^|[^A-Za-z0-9_.$])eval\(|new Function|embind' "$dest/whisper-wasm.mjs"; then
    echo "$v: whisper-wasm.mjs uses eval/new Function/embind (blocked by the CSP)" >&2
    exit 1
  fi
}

build_variant mt
build_variant st
(cd "$OUT/$VERSION" && ls -l mt st && sha256sum mt/* st/*)
