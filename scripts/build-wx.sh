#!/bin/bash
# Build the wxWidgets WebAssembly port as static libraries.
set -euo pipefail
source "$(dirname "$0")/env.sh"
WX="$TP/wxwidgets"; B="$BUILD/wx"
embuilder build zlib >/dev/null
SYS="$(em-config CACHE)/sysroot"
mkdir -p "$B"; cd "$B"
# Hosts such as Cloudflare Workers take files of up to 25 MiB
export CFLAGS="${CFLAGS/-O2/-Os}" CXXFLAGS="${CXXFLAGS/-O2/-Os}"
if [ ! -f Makefile ]; then
  # The copy bundled with it predates the emscripten triplet.
  cp "$WX/config.sub" "$WX/3rdparty/pcre/config.sub"
  # Generated autotools files must look newer than their inputs, or make tries to regenerate them.
  for f in aclocal.m4 configure Makefile.in src/config.h.in; do
    [ -e "$WX/3rdparty/pcre/$f" ] && touch "$WX/3rdparty/pcre/$f"
  done
  export CFLAGS="$CFLAGS -DZ_HAVE_UNISTD_H=1 -I$SYS/include -I$PREFIX/include"
  export CXXFLAGS="$CXXFLAGS -DZ_HAVE_UNISTD_H=1 -I$SYS/include -I$PREFIX/include -I$B/3rdparty/pcre/src"
  emconfigure "$WX/configure" --host=wasm32-unknown-emscripten --without-subdirs --disable-shared \
    --with-opengl --enable-exceptions --disable-richtext --without-libtiff --without-libjpeg --disable-xlocale \
    --with-cxx=20 --enable-utf8 --with-zlib=sys --with-expat=sys --with-regex=builtin --disable-debug_flag
fi
[ -e "$WX/3rdparty/pcre/src/pcre2_chartables.c" ] || ln -sf pcre2_chartables.c.dist "$WX/3rdparty/pcre/src/pcre2_chartables.c"
emmake make -j"$JOBS" -C 3rdparty/pcre
emmake make -j"$JOBS"
# wx-config names the libraries without the host suffix they were built with.
cd lib
for f in libwx*-wasm32-unknown-emscripten.a; do ln -sf "$f" "${f/-wasm32-unknown-emscripten/}"; done
