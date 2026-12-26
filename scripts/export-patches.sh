#!/bin/bash
# Write the changes made in third_party/ back to patches/.
set -euo pipefail
cd "$(dirname "$0")/.."
git -C third_party/wxwidgets add -N include src
git -C third_party/wxwidgets diff --ignore-submodules=all > patches/wxwidgets.patch
git -C third_party/aegisub diff > patches/aegisub.patch
git -C third_party/cffi-lua diff > patches/cffi-lua.patch
git -C third_party/ffms2 diff > patches/ffms2.patch
# Lua comes as an archive, so compare with a fresh copy of it
orig=$(mktemp -d); trap 'rm -r "$orig"' EXIT
tar xf third_party/dl/lua-5.1.5.tar.gz -C "$orig"
(cd "$orig" && ln -s "$OLDPWD/third_party/lua-5.1.5" new && diff -ru lua-5.1.5/ new/ || true) \
  | sed -E '/^diff /d; s|^--- lua-5.1.5/([^\t]*).*|--- a/\1|; s|^\+\+\+ new/([^\t]*).*|+++ b/\1|' > patches/lua.patch
