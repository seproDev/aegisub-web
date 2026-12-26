#!/bin/bash
# Build the native libraries Aegisub links against. Each library is its own
# function and is skipped once its stamp exists; delete build/stamps/<name> to redo it.
# Usage: build-deps.sh [name...]
set -euo pipefail
source "$(dirname "$0")/env.sh"
SRC_AEGI="$TP/aegisub"
mkdir -p "$BUILD/stamps" "$BUILD/logs"

CROSS="$BUILD/emscripten.ini"
quote() { printf "'%s'," $1; }
cat > "$CROSS" <<EOF
[binaries]
c = 'emcc'
cpp = 'em++'
ar = 'emar'
ranlib = 'emranlib'
strip = 'true'
pkg-config = 'pkg-config'
[properties]
pkg_config_libdir = '$PREFIX/lib/pkgconfig'
# It exists but always fails, and Fontconfig can't lock its cache then
has_function_link = false
[built-in options]
c_args = [$(quote "$CFLAGS")]
cpp_args = [$(quote "$CXXFLAGS")]
c_link_args = [$(quote "$ABI_FLAGS")]
cpp_link_args = [$(quote "$LDFLAGS")]
[host_machine]
system = 'emscripten'
cpu_family = 'wasm32'
cpu = 'wasm32'
endian = 'little'
EOF

meson_build() { # name srcdir args...
  local n=$1 s=$2; shift 2
  rm -rf "$BUILD/$n"
  # The flags are already in the cross file; leaving them in the environment would apply them to host tools too.
  env -u CFLAGS -u CXXFLAGS -u LDFLAGS meson setup "$BUILD/$n" "$s" --cross-file "$CROSS" --prefix "$PREFIX" --libdir lib \
    --buildtype release -Ddefault_library=static "$@"
  # Through a folder of its own, for paths which are only valid in the browser (/etc/fonts)
  rm -rf "$BUILD/$n-install"
  DESTDIR="$BUILD/$n-install" ninja -C "$BUILD/$n" -j"$JOBS" install
  cp -r "$BUILD/$n-install$PREFIX/." "$PREFIX/"
  # Meson records its own thread pool size for users of the library; the app sets that.
  sed -i 's/ -sPTHREAD_POOL_SIZE=[0-9]*//g' "$PREFIX"/lib/pkgconfig/*.pc
}
lib() { # name includes... -- files... : compile straight to a static library
  local n=$1; shift; local flags=(); while [ "$1" != -- ]; do flags+=("$1"); shift; done; shift
  local o="$BUILD/$n"; rm -rf "$o"; mkdir -p "$o"
  printf '%s\n' "$@" | xargs -P"$JOBS" -I{} sh -c '
    f="$1"; o="$2/$(echo "$f" | md5sum | cut -c1-8)-$(basename "$f").o"; shift 2
    case "$f" in *.c) emcc $CFLAGS "$@" -c "$f" -o "$o";; *) em++ $CXXFLAGS "$@" -c "$f" -o "$o";; esac' _ {} "$o" "${flags[@]}"
  rm -f "$PREFIX/lib/lib$n.a"; emar rcs "$PREFIX/lib/lib$n.a" "$o"/*.o
}
pc() { # name version libs cflags
  printf 'Name: %s\nDescription: %s\nVersion: %s\nLibs: %s\nCflags: -I%s %s\n' "$1" "$1" "$2" "$3" "$PREFIX/include" "${4:-}" > "$PREFIX/lib/pkgconfig/$1.pc"
}

b_ports() { embuilder build zlib; pc zlib 1.3.1 -sUSE_ZLIB=1 -sUSE_ZLIB=1; }
b_freetype() { meson_build freetype "$TP/freetype" -Dpng=disabled -Dbrotli=disabled -Dbzip2=disabled -Dharfbuzz=disabled -Dzlib=disabled -Dmmap=disabled; } # mmap would copy whole files
b_fribidi() { meson_build fribidi "$TP/fribidi" -Ddocs=false -Dbin=false -Dtests=false; }
b_harfbuzz() { meson_build harfbuzz "$TP/harfbuzz" -Dtests=disabled -Ddocs=disabled -Dutilities=disabled -Dicu=disabled -Dglib=disabled -Dgobject=disabled -Dcairo=disabled -Dfreetype=disabled -Doptimization=s; }
b_expat() {
  local E="$TP/expat-2.7.4/lib"
  : > "$E/expat_config.h" # everything it would contain is passed as a flag below
  lib expat -DXML_POOR_ENTROPY -DHAVE_MEMMOVE -DXML_CONTEXT_BYTES=1024 -DXML_NS -DXML_DTD -DXML_GE=1 -DXML_STATIC -DBYTEORDER=1234 -- "$E"/xmlparse.c "$E"/xmlrole.c "$E"/xmltok.c
  cp "$E"/{expat.h,expat_external.h} "$PREFIX/include/"; pc expat 2.7.4 "-L$PREFIX/lib -lexpat"
}
b_fontconfig() {
  meson_build fontconfig "$TP/fontconfig" -Ddoc=disabled -Dtests=disabled -Dtools=disabled -Dcache-build=disabled -Dnls=disabled -Diconv=disabled \
    -Dxml-backend=expat --sysconfdir /etc --localstatedir /var --datadir /usr/share -Ddefault-fonts-dirs=/usr/share/fonts -Dcache-dir=/tmp/fontconfig
}
b_libass() { meson_build libass "$TP/libass" -Dfontconfig=enabled -Dasm=disabled -Dtest=disabled -Dcompare=disabled; }
b_dav1d() { meson_build dav1d "$TP/dav1d" -Denable_asm=false -Denable_tools=false -Denable_tests=false; }
# What people subtitle, including old files. All of FFmpeg's formats, hundreds from
# games and studio equipment, would add 5 MB.
FFMPEG_DECODERS="h264 hevc vvc vp8 vp9 libdav1d mpeg1video mpeg2video mpegvideo mpeg4 msmpeg4v1 msmpeg4v2 msmpeg4v3 wmv1 wmv2 wmv3 vc1 theora vp3 vp5 vp6 vp6a vp6f
  flv h261 h263 h263i h263p rv10 rv20 rv30 rv40 svq1 svq3 cinepak indeo2 indeo3 indeo4 indeo5 mjpeg mjpegb msvideo1 msrle qtrle rpza tscc tscc2 cscd zmbv dvvideo
  prores dnxhd cfhd hap hqx ffv1 huffyuv hymt ffvhuff utvideo magicyuv lagarith fraps cllc sheervideo rawvideo v210 v210x v308 v408 v410 r210 r10k y41p yuv4 zlib png apng gif webp jpeg2000
  aac aac_latm ac3 eac3 truehd mlp dca mp1 mp1float mp2 mp2float mp3 mp3float opus vorbis flac alac wavpack tta tak ape als shorten wmav1 wmav2 wmapro wmalossless wmavoice
  amrnb amrwb cook sipr ra_144 ra_288 ralf atrac3 atrac3p nellymoser speex qdm2 mace3 mace6 mpc7 mpc8 gsm gsm_ms ilbc
  pcm_alaw pcm_bluray pcm_dvd pcm_f32be pcm_f32le pcm_f64be pcm_f64le pcm_mulaw pcm_s8 pcm_s8_planar pcm_s16be pcm_s16be_planar pcm_s16le pcm_s16le_planar pcm_s24be pcm_s24le
  pcm_s24le_planar pcm_s32be pcm_s32le pcm_s32le_planar pcm_u8 pcm_u16le pcm_u24le s302m adpcm_ima_qt adpcm_ima_wav adpcm_ms adpcm_swf adpcm_yamaha adpcm_g722 adpcm_g726"
FFMPEG_DEMUXERS="matroska mov avi mpegts mpegtsraw mpegps mpegvideo asf flv live_flv ogg rm ivf nut mxf gxf dv wtv ivr nsv nuv swf h264 hevc vvc obu av1 vc1 vc1t m4v h261 h263 mjpeg rawvideo yuv4mpegpipe
  avs2 apng gif concat wav w64 aiff au caf flac mp3 aac ac3 eac3 truehd mlp dts dtshd ape wv tta tak amr mpc mpc8 voc xwma oma sox shorten ilbc gsm loas spdif"
b_ffmpeg() {
  rm -rf "$BUILD/ffmpeg"; mkdir -p "$BUILD/ffmpeg"; cd "$BUILD/ffmpeg"
  env -u CFLAGS -u CXXFLAGS -u LDFLAGS "$TP/ffmpeg/configure" --prefix="$PREFIX" --enable-cross-compile --target-os=none --arch=wasm \
    --disable-stripping --disable-programs --disable-doc --disable-debug --disable-autodetect \
    --disable-avdevice --disable-avfilter --disable-encoders --disable-muxers --disable-network --disable-shared --enable-static \
    --disable-hwaccels --disable-protocols --enable-protocol=file --disable-bsfs --disable-decoders --disable-demuxers \
    $(printf -- '--enable-decoder=%s ' $FFMPEG_DECODERS) $(printf -- '--enable-demuxer=%s ' $FFMPEG_DEMUXERS) \
    --enable-pthreads --enable-zlib --enable-libdav1d --pkg-config=pkg-config --pkg-config-flags=--static \
    --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib --nm=emnm \
    --extra-cflags="$ABI_FLAGS $PATH_FLAGS -msimd128 -sUSE_ZLIB=1" --extra-ldflags="$ABI_FLAGS -sUSE_ZLIB=1" --optflags=-O3
  make -j"$JOBS" install
}
b_ffms2() {
  lib ffms2 -std=c++17 -DFFMS_EXPORTS -D__STDC_CONSTANT_MACROS -sUSE_ZLIB=1 -I"$TP/ffms2/include" -I"$TP/ffms2/src/core" -I"$PREFIX/include" -- "$TP"/ffms2/src/core/*.cpp
  cp "$TP"/ffms2/include/*.h "$PREFIX/include/"
  local v; v=$(sed -nE 's/^#define FFMS_VERSION \(\(([0-9]+) << 24\) \| \(([0-9]+) << 16\) \| \(([0-9]+) << 8\).*/\1.\2.\3/p' "$TP/ffms2/include/ffms.h")
  pc ffms2 "$v" "-L$PREFIX/lib -lffms2"; echo "Requires: libavformat libavcodec libswscale libavutil libswresample" >> "$PREFIX/lib/pkgconfig/ffms2.pc"
}
b_icu() {
  # The build runs its own tools, so a native build has to exist first. The app loads
  # the data as a file (package.sh), hence the archive packaging.
  local S="$TP/icu/source" C="--disable-samples --disable-tests --disable-extras --disable-icuio --disable-layoutex"
  mkdir -p "$BUILD/icu-host" "$BUILD/icu"
  (cd "$BUILD/icu-host" && env -u CFLAGS -u CXXFLAGS -u LDFLAGS CC=gcc CXX=g++ CXXFLAGS="-O1 -std=c++11" "$S/configure" $C && env -u CFLAGS -u CXXFLAGS -u LDFLAGS make -j"$JOBS")
  cp "$TP/wxwidgets/config.sub" "$S/config.sub"
  local CFLAGS="${CFLAGS/-O2/-Os}" CXXFLAGS="${CXXFLAGS/-O2/-Os}"
  cd "$BUILD/icu" && ac_cv_c_bigendian=no emconfigure "$S/configure" --host=wasm32-unknown-emscripten --prefix="$PREFIX" --with-cross-build="$BUILD/icu-host" \
    --datadir=/usr/share --enable-static --disable-shared --disable-tools --with-data-packaging=archive $C icu_cv_host_frag=mh-linux
  rm -rf "$BUILD/icu-install"
  emmake make -j"$JOBS" install DESTDIR="$BUILD/icu-install"
  cp -r "$BUILD/icu-install$PREFIX/." "$PREFIX/"
}
b_boost() {
  local B="$TP/boost_1_83_0"
  [ -e "$PREFIX/include/boost" ] || ln -s "$B/boost" "$PREFIX/include/boost"
  local L="$B/libs/locale/src/boost/locale"
  lib boost -std=c++20 -DBOOST_ALL_NO_LIB=1 -DBOOST_THREAD_BUILD_LIB=1 -DBOOST_LOCALE_WITH_ICU=1 -DBOOST_LOCALE_NO_POSIX_BACKEND=1 -DBOOST_LOCALE_NO_WINAPI_BACKEND=1 \
    -DBOOST_LOCALE_NO_STD_BACKEND=1 -DBOOST_HAS_ICU=1 -I"$PREFIX/include" -I"$B/libs/locale/src" -- \
    "$B"/libs/chrono/src/*.cpp "$B"/libs/thread/src/future.cpp "$B"/libs/thread/src/tss_null.cpp "$B"/libs/thread/src/pthread/{once,thread}.cpp \
    "$L"/encoding/codepage.cpp "$L"/shared/*.cpp "$L"/util/*.cpp "$L"/icu/*.cpp "$B"/libs/regex/src/*.cpp
  pc aegisub-boost 1.83.0 "-L$PREFIX/lib -lboost" "-DBOOST_ALL_NO_LIB=1"; echo "Requires: icu-i18n icu-uc" >> "$PREFIX/lib/pkgconfig/aegisub-boost.pc"
}
b_hunspell() {
  lib hunspell -DHUNSPELL_STATIC -DBUILDING_LIBHUNSPELL -I"$TP/hunspell-1.7.2/src/hunspell" -- "$TP"/hunspell-1.7.2/src/hunspell/*.cxx
  mkdir -p "$PREFIX/include/hunspell"; cp "$TP"/hunspell-1.7.2/src/hunspell/*.{h,hxx} "$PREFIX/include/hunspell/"
  pc hunspell 1.7.2 "-L$PREFIX/lib -lhunspell" "-I$PREFIX/include/hunspell -DHUNSPELL_STATIC"
}
b_uchardet() {
  lib uchardet -I"$TP/uchardet-0.0.8/src" -- "$TP"/uchardet-0.0.8/src/*.cpp "$TP"/uchardet-0.0.8/src/LangModels/*.cpp
  mkdir -p "$PREFIX/include/uchardet"; cp "$TP/uchardet-0.0.8/src/uchardet.h" "$PREFIX/include/uchardet/"
  pc uchardet 0.0.8 "-L$PREFIX/lib -luchardet" "-I$PREFIX/include/uchardet"
}
b_libffi() {
  rm -rf "$BUILD/libffi"; mkdir -p "$BUILD/libffi"; cd "$BUILD/libffi"
  emconfigure "$TP/libffi-3.8.3/configure" --host=wasm32-unknown-linux --prefix="$PREFIX" --enable-static --disable-shared --disable-dependency-tracking \
    --disable-builddir --disable-multi-os-directory --disable-raw-api --disable-docs
  make -j"$JOBS" install
}
b_clipper2() {
  local C="$TP/Clipper2/CPP/Clipper2Lib"
  lib clipper2 -std=c++17 -I"$C/include" -- "$C"/src/clipper.{engine,offset}.cpp "$TP/ILL-Aegisub-Scripts/ffi-packages/Clipper2/clipper.wrap.cpp"
}
b_polyclipping() {
  lib polyclipping -w -I"$TP/libpolyclipping" -- "$TP/libpolyclipping/clipper.cpp" "$TP/zeref-Aegisub-Scripts/dependencies/libpolyclipping/clipper.wrap.cpp"
}
b_images() {
  lib lodepng -- "$TP/lodepng/lodepng.cpp"
  lib gif -w -I"$TP/giflib/lib" -- "$TP"/giflib/lib/{dgif_lib,gif_err,gifalloc}.c
  cp "$TP/lodepng/lodepng.h" "$TP/giflib/lib/gif_lib.h" "$PREFIX/include/"
  rm -rf "$BUILD/libjpeg-turbo"
  emcmake cmake -S "$TP/libjpeg-turbo" -B "$BUILD/libjpeg-turbo" -G Ninja -DCMAKE_BUILD_TYPE=Release -DENABLE_SHARED=OFF -DWITH_SIMD=OFF -DCMAKE_POLICY_VERSION_MINIMUM=3.5
  ninja -C "$BUILD/libjpeg-turbo" turbojpeg-static
  cp "$BUILD/libjpeg-turbo/libturbojpeg.a" "$PREFIX/lib/"; cp "$TP/libjpeg-turbo/turbojpeg.h" "$PREFIX/include/"
}
b_lua() {
  # LuaJIT has no WebAssembly backend; Lua 5.1 is the same language level and C API.
  local L="$TP/lua-5.1.5/src"; local f=(); for x in "$L"/*.c; do case "$x" in */lua.c|*/luac.c|*/print.c) ;; *) f+=("$x");; esac; done
  lib lua -DLUA_USE_POSIX=0 -DLUA_USELONGLONG -- "${f[@]}"
  cp "$L"/{lua.h,luaconf.h,lualib.h,lauxlib.h} "$PREFIX/include/"
  # luabins has a copy of a Lua internal which LuaJIT doesn't export but Lua does
  lib luabins -DluaO_log2=luabins_log2 -I"$PREFIX/include" -- "$SRC_AEGI"/subprojects/luabins/src/*.c
  cp "$SRC_AEGI"/subprojects/luabins/src/luabins.h "$PREFIX/include/"
  cp "$TP/lua-5.1.5/etc/lua.hpp" "$PREFIX/include/"
  # LuaJIT's FFI. src/native_libs.cpp has the functions it can call
  lib cffi -Ddlopen=web_dlopen -Ddlsym=web_dlsym -Ddlclose=web_dlclose -Ddlerror=web_dlerror -std=c++14 -fno-rtti -DNDEBUG -DFFI_LITTLE_ENDIAN -I"$PREFIX/include" -- $(ls "$TP"/cffi-lua/src/*.cc)
  # A library automation scripts load; src/native_libs.cpp hands them its functions
  lib subinspector -I"$PREFIX/include" -- "$TP/SubInspector/src/SubInspector.c"
  cp "$TP/SubInspector/src/SubInspector.h" "$PREFIX/include/"
  pc aegisub-lua 5.1.5 "-L$PREFIX/lib -lluabins -lcffi -lffi -llua -lsubinspector -lclipper2 -lpolyclipping -llodepng -lgif -lturbojpeg"; echo "Requires: libass" >> "$PREFIX/lib/pkgconfig/aegisub-lua.pc"
}

ALL="ports freetype fribidi harfbuzz expat fontconfig libass dav1d ffmpeg ffms2 icu boost hunspell uchardet libffi clipper2 polyclipping images lua"
for t in ${@:-$ALL}; do
  [ -f "$BUILD/stamps/$t" ] && { echo "$t: up to date"; continue; }
  echo "$t: building"
  # Not `if ( ... )`: bash ignores set -e inside a condition, which would stamp failed builds.
  set +e; ( set -e; b_$t ) >"$BUILD/logs/$t.log" 2>&1; rc=$?; set -e
  if [ $rc = 0 ]; then touch "$BUILD/stamps/$t"; echo "$t: ok"
  else echo "$t: FAILED"; tail -25 "$BUILD/logs/$t.log"; exit 1; fi
done
