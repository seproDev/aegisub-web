#!/bin/bash
# Compile Aegisub itself. Needs build-wx.sh and build-deps.sh to have run.
set -euo pipefail
source "$(dirname "$0")/env.sh"
APP="$BUILD/aegisub"
export AEGISUB_BUILD_BRANCH=web # shown in the version when built from a detached checkout
CROSS="$BUILD/aegisub.ini"
sed "s|^pkg-config = .*|&\nwx-config = '$BUILD/wx/wx-config'|" "$BUILD/emscripten.ini" > "$CROSS"
if [ ! -f "$APP/build.ninja" ]; then
  env -u CFLAGS -u CXXFLAGS -u LDFLAGS meson setup "$APP" "$TP/aegisub" --cross-file "$CROSS" --prefix /usr \
    --buildtype release -Doptimization=2 -Ddefault_library=static -Db_pch=false -Dtests=false -Denable_update_checker=false \
    -Dalsa=disabled -Dopenal=disabled -Dlibpulse=disabled -Dportaudio=disabled -Dfftw3=disabled -Dlibportal=disabled \
    -Dffms2=enabled -Dhunspell=enabled -Duchardet=enabled -Dcredit=web -Dwasmfs_include="$ROOT/tools/emsdk/upstream/emscripten/system/lib/wasmfs" --force-fallback-for=iconv
fi
ninja -C "$APP" -j"$JOBS" "$@"
