#!/usr/bin/env bash
# Baut die beiden WebAssembly-Codecs neu und legt sie in site/codecs/ ab.
# Voraussetzungen: git, cmake, ninja, python3, ca. 3 GB freier Speicher.
# Die erzeugten Dateien sind eingecheckt, ein Neubau ist nur nötig,
# wenn die Encoder aktualisiert werden sollen.
set -euo pipefail

EMSDK_VERSION=7.0.1
MOZJPEG_REF=08265790774cd0714832c9e675522acbe5581437   # mozjpeg master, 2025-06-23
LIBJXL_TAG=v0.13.0

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="${WORK:-$ROOT/wasm/.build}"
OUT="$ROOT/site/codecs"
mkdir -p "$WORK" "$OUT"
cd "$WORK"

if [ ! -d emsdk ]; then
  git clone --depth 1 https://github.com/emscripten-core/emsdk.git
  ./emsdk/emsdk install "$EMSDK_VERSION"
  ./emsdk/emsdk activate "$EMSDK_VERSION"
fi
# shellcheck disable=SC1091
source ./emsdk/emsdk_env.sh

# --- mozjpeg ---------------------------------------------------------------
if [ ! -d mozjpeg ]; then
  git clone https://github.com/mozilla/mozjpeg.git
  git -C mozjpeg checkout -q "$MOZJPEG_REF"
fi
emcmake cmake -S mozjpeg -B mozjpeg/build-wasm -G Ninja \
  -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DWITH_SIMD=OFF \
  -DWITH_TURBOJPEG=OFF -DPNG_SUPPORTED=OFF -DCMAKE_C_FLAGS="-O3"
ninja -C mozjpeg/build-wasm libjpeg.a

# --- libjxl ----------------------------------------------------------------
if [ ! -d libjxl ]; then
  git clone --depth 1 --branch "$LIBJXL_TAG" --recursive --shallow-submodules \
    https://github.com/libjxl/libjxl.git
fi
emcmake cmake -S libjxl -B libjxl/build-wasm -G Ninja \
  -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DBUILD_TESTING=OFF \
  -DJPEGXL_ENABLE_TOOLS=OFF -DJPEGXL_ENABLE_DEVTOOLS=OFF \
  -DJPEGXL_ENABLE_BENCHMARK=OFF -DJPEGXL_ENABLE_EXAMPLES=OFF \
  -DJPEGXL_ENABLE_JNI=OFF -DJPEGXL_ENABLE_SJPEG=OFF -DJPEGXL_ENABLE_OPENEXR=OFF \
  -DJPEGXL_ENABLE_MANPAGES=OFF -DJPEGXL_ENABLE_DOXYGEN=OFF \
  -DJPEGXL_ENABLE_JPEGLI=OFF -DJPEGXL_BUNDLE_LIBPNG=OFF \
  -DJPEGXL_ENABLE_SKCMS=ON -DJPEGXL_ENABLE_TRANSCODE_JPEG=ON \
  -DJPEGXL_ENABLE_BOXES=ON -DJPEGXL_ENABLE_TCMALLOC=OFF \
  -DCMAKE_C_FLAGS="-msimd128 -O3" -DCMAKE_CXX_FLAGS="-msimd128 -O3"
ninja -C libjxl/build-wasm jxl jxl_cms

# --- Wrapper linken ----------------------------------------------------------
COMMON=(-sMODULARIZE -sEXPORT_ES6 -sENVIRONMENT=web,worker,node
  -sALLOW_MEMORY_GROWTH -sMAXIMUM_MEMORY=4GB -sFILESYSTEM=0
  -sEXPORTED_RUNTIME_METHODS=HEAPU8,UTF8ToString
  -sEXPORTED_FUNCTIONS=_malloc,_free)

emcc -O3 "$ROOT/wasm/jpegopt.c" -I mozjpeg -I mozjpeg/build-wasm \
  mozjpeg/build-wasm/libjpeg.a -o "$OUT/jpegopt.mjs" "${COMMON[@]}"

J=libjxl/build-wasm
em++ -O3 -msimd128 -std=c++17 "$ROOT/wasm/jxlenc.cc" \
  -I libjxl/lib/include -I "$J/lib/include" \
  "$J/lib/libjxl.a" "$J/lib/libjxl_cms.a" \
  "$J/third_party/brotli/libbrotlienc.a" "$J/third_party/brotli/libbrotlicommon.a" \
  "$J/third_party/highway/libhwy.a" \
  -o "$OUT/jxlenc.mjs" "${COMMON[@]}"

ls -la "$OUT"
