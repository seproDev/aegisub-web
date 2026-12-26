#!/bin/bash
# Download the pinned sources and the Emscripten SDK, and apply patches/.
# Leaves everything that is already there alone; delete a folder in third_party/ to fetch it again.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TP="$ROOT/third_party"
EMSDK_VERSION=6.0.6
mkdir -p "$TP/dl" "$ROOT/tools"

repo() { # folder url commit
  [ -d "$TP/$1" ] && return
  echo "fetching $1"
  rm -rf "$TP/$1.tmp"; git init -q "$TP/$1.tmp"
  git -C "$TP/$1.tmp" remote add origin "$2"
  git -C "$TP/$1.tmp" fetch -q --depth 1 origin "$3"
  git -C "$TP/$1.tmp" -c advice.detachedHead=false checkout -q FETCH_HEAD
  if [ -n "${4:-}" ]; then "$4" "$TP/$1.tmp"; fi
  mv "$TP/$1.tmp" "$TP/$1"
}
archive() { # folder url sha256 [patch]
  [ -d "$TP/$1" ] && return
  echo "fetching $1"
  local f="$TP/dl/$(basename "$2")"
  curl -fsSL --retry 3 -o "$f" "$2"
  echo "$3  $f" | sha256sum -c --quiet
  tar xf "$f" -C "$TP"
  if [ -n "${4:-}" ]; then patch -s -d "$TP/$1" -p1 < "$ROOT/patches/$4"; fi
}
patch_cffi() { git -C "$1" apply --whitespace=nowarn "$ROOT/patches/cffi-lua.patch"; }
patch_ffms2() { git -C "$1" apply "$ROOT/patches/ffms2.patch"; }
patch_wx() {
  local sha path url
  for path in 3rdparty/pcre 3rdparty/nanosvg src/png; do
    sha=$(git -C "$1" ls-tree HEAD "$path" | awk '{print $3}')
    url=$(git config -f "$1/.gitmodules" "submodule.$path.url")
    (cd "$1/$path" && git init -q && git fetch -q --depth 1 "$url" "$sha" && git checkout -q FETCH_HEAD && rm -rf .git)
  done
  git -C "$1" apply "$ROOT/patches/wxwidgets.patch"
}
patch_aegisub() {
  git -C "$1" apply "$ROOT/patches/aegisub.patch"
  ln -s ../../../src "$1/src/web"
}

repo aegisub https://github.com/TypesettingTools/Aegisub b8896988512daa1cc4577182c9d1732afbf0d628 patch_aegisub
repo wxwidgets https://github.com/PCBJam/wxWidgets 101c656b8b80051c9ee82155479dec7943e883af patch_wx
repo ffmpeg https://github.com/FFmpeg/FFmpeg 9047fa1b084f76b1b4d065af2d743df1b40dfb56
repo ffms2 https://github.com/FFMS/ffms2 3af2ef2ae47bc30b64597c9e419e5b19c4bda7d8 patch_ffms2
repo dav1d https://github.com/videolan/dav1d 6c7bee685677fd997a431302be4fea8ea4017606
repo libass https://github.com/libass/libass 4a05d8127f525943ebf45fdc6497c9e665947f0d
repo freetype https://gitlab.freedesktop.org/freetype/freetype.git 0a0221a1347e2f1e07c395263540026e9a0aa7c7
repo fribidi https://github.com/fribidi/fribidi b93119f5fdc7ea47672cc304c1455ffa6dfe7536
repo harfbuzz https://github.com/harfbuzz/harfbuzz eb033319fc2ebe723597fa497d4bb4331bab8b6b
repo fontconfig https://gitlab.freedesktop.org/fontconfig/fontconfig.git 6d0a98982ec351c165c9224c8b7dbdfca3010e47
repo SubInspector https://github.com/TypesettingTools/SubInspector a346959b24ec5b950b44ea72c3d72f8d08c54222
repo Yutils https://github.com/TypesettingTools/Yutils 364f8fa5a9d909bcdd77aa6f1fc426a0b73c8187
repo cffi-lua https://github.com/q66/cffi-lua 2621884230c9072ad77f7379609b74c9d6dbeb86 patch_cffi
repo ffi-experiments https://github.com/TypesettingTools/ffi-experiments 3d31f77b752a95c1e4186582dcaf39a21301c5a9
# Native libraries of automation scripts, with the wrappers their authors build them with
repo ILL-Aegisub-Scripts https://github.com/TypesettingTools/ILL-Aegisub-Scripts f3e581c04d74669bcf724f9fd2e49cf6c5c7607b
repo Clipper2 https://github.com/AngusJohnson/Clipper2 866e40201476b9af9fec5ce80de16bf0b03eff7a
repo zeref-Aegisub-Scripts https://github.com/TypesettingTools/zeref-Aegisub-Scripts e126c97f410156620aec1d77f60c7bd00e0668a4
repo libpolyclipping https://github.com/tamasmeszaros/libpolyclipping 784ff113071f1fa7832ebe74667f2fd0756c634f
repo lodepng https://github.com/lvandeve/lodepng 997936fd2b45842031e4180d73d7880e381cf33f
repo giflib https://github.com/rcancro/giflib 4b0c893cfddf16421bd3f59207fdf65f06e9a10d
repo libjpeg-turbo https://github.com/libjpeg-turbo/libjpeg-turbo 8162eddf041e0be26f5c671bb6528723c55fed9d
archive boost_1_83_0 https://archives.boost.io/release/1.83.0/source/boost_1_83_0.tar.gz c0685b68dd44cc46574cce86c4e17c0f611b15e195be9848dfd0769a0a207628
archive icu https://github.com/unicode-org/icu/releases/download/release-67-1/icu4c-67_1-src.tgz 94a80cd6f251a53bd2a997f6f1b5ac6653fe791dfab66e1eb0227740fb86d5dc
archive hunspell-1.7.2 https://github.com/hunspell/hunspell/releases/download/v1.7.2/hunspell-1.7.2.tar.gz 11ddfa39afe28c28539fe65fc4f1592d410c1e9b6dd7d8a91ca25d85e9ec65b8
archive uchardet-0.0.8 https://www.freedesktop.org/software/uchardet/releases/uchardet-0.0.8.tar.xz e97a60cfc00a1c147a674b097bb1422abd9fa78a2d9ce3f3fdcc2e78a34ac5f0
archive expat-2.7.4 https://github.com/libexpat/libexpat/releases/download/R_2_7_4/expat-2.7.4.tar.xz 9e9cabb457c1e09de91db2706d8365645792638eb3be1f94dbb2149301086ac0
archive libffi-3.8.3 https://github.com/libffi/libffi/releases/download/v3.8.3/libffi-3.8.3.tar.gz ec4eced49619165c5a18a66b00a0a501250e74eb1b0e7b6547c8beabf95a98e2
archive lua-5.1.5 https://www.lua.org/ftp/lua-5.1.5.tar.gz 2640fc56a795f29d28ef15e13c34a47e223960b0240e8cb0a82d9b0738695333 lua.patch
archive liberation-fonts-ttf-2.1.5 https://github.com/liberationfonts/liberation-fonts/files/7261482/liberation-fonts-ttf-2.1.5.tar.gz 7191c669bf38899f73a2094ed00f7b800553364f90e2637010a69c0e268f25d0
if [ ! -d "$TP/DependencyControl" ]; then # a zip without a top level folder
  echo "fetching DependencyControl"
  f="$TP/dl/DependencyControl.zip"
  curl -fsSL --retry 3 -o "$f" https://github.com/TypesettingTools/DependencyControl/releases/download/v0.9.1/DependencyControl-v0.9.1.zip
  echo "84f97da5eaee5fa44c73fdecfbf68677c3ba05973acc44a13eec02efc9833d00  $f" | sha256sum -c --quiet
  unzip -q "$f" -d "$TP/DependencyControl"
  curl -fsSL -o "$TP/DependencyControl/LICENSE" https://raw.githubusercontent.com/TypesettingTools/DependencyControl/v0.9.1/LICENSE
fi
# SCOWL based, under a permissive license
for f in en_US.aff README_en_US.txt en_US.dic; do
  [ -f "$TP/dictionaries/$f" ] || curl -fsSL --create-dirs -o "$TP/dictionaries/$f" \
    "https://raw.githubusercontent.com/LibreOffice/dictionaries/79195b017e6d70151337856c59e7d13d311d6630/en/$f"
done

if [ ! -d "$ROOT/tools/emsdk/upstream" ]; then
  echo "installing Emscripten $EMSDK_VERSION"
  [ -d "$ROOT/tools/emsdk" ] || git clone -q --depth 1 https://github.com/emscripten-core/emsdk "$ROOT/tools/emsdk"
  "$ROOT/tools/emsdk/emsdk" install "$EMSDK_VERSION"
  "$ROOT/tools/emsdk/emsdk" activate "$EMSDK_VERSION"
  patch -d "$ROOT/tools/emsdk/upstream/emscripten" -p1 < "$ROOT/patches/emscripten.patch"
  # Precompiled without the patch; the first link builds it again
  rm -f "$ROOT"/tools/emsdk/upstream/emscripten/cache/sysroot/lib/wasm32-emscripten/libwasmfs*
fi
