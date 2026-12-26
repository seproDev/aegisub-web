# Shared environment for every build script. Source it, don't run it.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TP="$ROOT/third_party"
BUILD="$ROOT/build"
PREFIX="$BUILD/sysroot"
JOBS="${JOBS:-12}"
source "$ROOT/tools/emsdk/emsdk_env.sh" >/dev/null 2>&1

# Every object must agree on these: threads need shared memory, and wx suspends
# through JSPI, which requires native wasm exceptions and wasm setjmp/longjmp.
ABI_FLAGS="-pthread -fwasm-exceptions -sSUPPORT_LONGJMP=wasm -sWASM_LEGACY_EXCEPTIONS=1"
OPT_FLAGS="-O2"
# Assertions and exceptions name source files; where they are here is nobody's business
PATH_FLAGS="-ffile-prefix-map=$ROOT/="
export CFLAGS="$ABI_FLAGS $OPT_FLAGS $PATH_FLAGS" CXXFLAGS="$ABI_FLAGS $OPT_FLAGS $PATH_FLAGS" LDFLAGS="$ABI_FLAGS -L$PREFIX/lib"
export PKG_CONFIG_LIBDIR="$PREFIX/lib/pkgconfig" PKG_CONFIG_PATH="$PREFIX/lib/pkgconfig"
export EM_PKG_CONFIG_PATH="$PREFIX/lib/pkgconfig"
mkdir -p "$BUILD" "$PREFIX/lib/pkgconfig" "$PREFIX/include"
