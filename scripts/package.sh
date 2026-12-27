#!/bin/bash
# Put the compiled app, its data files and the page together in dist/.
set -euo pipefail
source "$(dirname "$0")/env.sh"
APP="$BUILD/aegisub"; D="$BUILD/data"; A="$TP/aegisub"
rm -rf "$D" "$ROOT/dist"; mkdir -p "$D"/usr/share/{hunspell,fonts,locale,aegisub/automation} "$D/etc/fonts" "$ROOT/dist"

# ICU data without what Aegisub never uses: charset tables, currencies, units,
# time zones, spelled-out numbers, stringprep. Halves the size.
export LD_LIBRARY_PATH="$BUILD/icu-host/lib:$BUILD/icu-host/stubdata"
ICUPKG="$BUILD/icu-host/bin/icupkg"; DAT="$TP/icu/source/data/in/icudt67l.dat"
"$ICUPKG" -l "$DAT" | grep -E '^(curr|rbnf|translit|unit|zone)/|\.cnv$|\.spp$|^(metaZones|timezoneTypes|windowsZones|zoneinfo64|currencyNumericCodes)\.res$|^confusables\.cfu$' > "$BUILD/icu-remove.txt"
"$ICUPKG" -r "$BUILD/icu-remove.txt" "$DAT" "$ROOT/dist/icudt67l.dat"
unset LD_LIBRARY_PATH

cp "$TP"/liberation-fonts-ttf-2.1.5/*.ttf "$D/usr/share/fonts/"
cp "$TP"/dictionaries/en_US.{aff,dic} "$D/usr/share/hunspell/"
cp "$ROOT/web/fonts.conf" "$D/etc/fonts/"
cp -r "$A"/automation/{autoload,demos,include} "$D/usr/share/aegisub/automation/"
# Installers of the desktop version include it, too
cp "$TP/Yutils/src/Yutils.lua" "$D/usr/share/aegisub/automation/include/"
# Copied to the user's folder on the first start (src/files.js), where it can update itself
mkdir "$D/usr/share/aegisub/depctrl"; cp -r "$TP"/DependencyControl/automation/{autoload,include} "$D/usr/share/aegisub/depctrl/"
# The Lua side of the built-in SubInspector, and what finds libraries for other modules: they are
# published where web pages can't download from
mkdir "$D/usr/share/aegisub/depctrl/include/SubInspector"; cp "$ROOT/third_party/SubInspector/examples/Aegisub/Inspector.moon" "$D/usr/share/aegisub/depctrl/include/SubInspector/"
mkdir "$D/usr/share/aegisub/depctrl/include/requireffi"; cp "$TP/ffi-experiments/requireffi/requireffi.moon" "$D/usr/share/aegisub/depctrl/include/requireffi/"
# The Lua side of the other libraries which are built in. DependencyControl doesn't install modules
# with native libraries, as there are none for this platform.
for module in ILL-Aegisub-Scripts/modules/{clipper2,ILL/IMG,ILL/IMG.moon} zeref-Aegisub-Scripts/modules/{zpolyclipping,zimg}; do
  to="$D/usr/share/aegisub/depctrl/include/${module#*/modules/}"; mkdir -p "$(dirname "$to")"; cp -r "$TP/$module" "$to"
done
find "$D" -name meson.build -delete
(cd "$APP/po" && find . -name aegisub.mo -exec cp --parents {} "$D/usr/share/locale/" \;)
# wxWidgets' own texts such as "Cancel", without those of parts Aegisub doesn't use
for dir in "$D"/usr/share/locale/*; do
  language=$(basename "$dir")
  for po in "$TP/wxwidgets/locale/$language.po" "$TP/wxwidgets/locale/${language%%_*}.po"; do
    [ -f "$po" ] || continue
    msggrep -N '../src/common/*' -N '../src/generic/*' -N '../include/*' "$po" | msgfmt -o "$dir/LC_MESSAGES/wxstd.mo" -
    break
  done
done

(cd "$ROOT/dist" && "$EMSDK/upstream/emscripten/tools/file_packager" data.data --preload "$D@/" --js-output=data.js --no-node 2>/dev/null)
cp "$APP"/aegisub.{js,wasm} "$ROOT/web"/{*.html,*.js,_headers,robots.txt} "$ROOT/dist/"
cp "$A/packages/desktop/scalable/aegisub.svg" "$ROOT/dist/icon.svg"

# See page.js
files=(aegisub.js aegisub.wasm data.js data.data icudt67l.dat page.js)
version=v/$(cd "$ROOT/dist" && cat "${files[@]}" | sha256sum | cut -c1-12)
mkdir -p "$ROOT/dist/$version"
(cd "$ROOT/dist" && mv "${files[@]}" "$version/")
sed -i "s|page\.js|$version/page.js|" "$ROOT/dist/index.html"

# Nothing about this computer should end up on a server, and Cloudflare refuses larger files
if grep -rlF -e "$ROOT/third_party" -e "$ROOT/build" -e "$ROOT/tools" -e "$ROOT/src/" "$ROOT/dist"; then echo "These files contain the path of this folder" >&2; exit 1; fi
if [ -n "$(find "$ROOT/dist" -size +25600k)" ]; then echo "Warning: a file is larger than 25 MiB" >&2; fi

# The licenses of everything that ends up in the files above
L="$BUILD/licenses"; rm -rf "$L"; mkdir "$L"
license() { cp "$TP/$2" "$L/$1.txt"; }
cp "$ROOT/LICENSE" "$L/Aegisub-web.txt"
license Aegisub aegisub/LICENCE
license wxWidgets wxwidgets/docs/licence.txt
license LGPL-2 wxwidgets/docs/lgpl.txt
license PCRE2 wxwidgets/3rdparty/pcre/LICENCE
license Scintilla wxwidgets/src/stc/scintilla/License.txt
license libpng wxwidgets/src/png/LICENSE
license FFmpeg ffmpeg/LICENSE.md
license LGPL-2.1 ffmpeg/COPYING.LGPLv2.1
license FFMS2 ffms2/COPYING
license dav1d dav1d/COPYING
license libass libass/COPYING
license FreeType freetype/docs/FTL.TXT
license FriBidi fribidi/COPYING
license HarfBuzz harfbuzz/COPYING
license Fontconfig fontconfig/COPYING
license Expat expat-2.7.4/COPYING
license ICU icu/LICENSE
license Boost boost_1_83_0/LICENSE_1_0.txt
license Hunspell hunspell-1.7.2/COPYING.MPL
license uchardet uchardet-0.0.8/COPYING
license Lua lua-5.1.5/COPYRIGHT
license SubInspector SubInspector/COPYING
license DependencyControl DependencyControl/LICENSE
license ffi-experiments ffi-experiments/LICENSE
license cffi-lua cffi-lua/COPYING.md
license libffi libffi-3.8.3/LICENSE
license Clipper2 Clipper2/LICENSE
sed -n "/^\/\*\*/,/\*\//p" "$TP/libpolyclipping/clipper.hpp" > "$L/libpolyclipping.txt" # has no file for it
license lodepng lodepng/LICENSE
license giflib giflib/COPYING
license libjpeg-turbo libjpeg-turbo/LICENSE.md
license zeref-Aegisub-Scripts zeref-Aegisub-Scripts/LICENSE
license ILL-Aegisub-Scripts ILL-Aegisub-Scripts/LICENSE
sed -n 2,20p "$TP/Yutils/src/Yutils.lua" > "$L/Yutils.txt" # has no file for it
license luabins aegisub/subprojects/luabins/COPYRIGHT
sed -n "/Copyright/,/\*\//p" "$A/subprojects/iconv/libiconv/iconv.c" > "$L/libiconv.txt" # COPYING is about the program iconv
license Liberation-Fonts liberation-fonts-ttf-2.1.5/LICENSE
license English-dictionary dictionaries/README_en_US.txt
# In the About dialog
(cd "$L" && tail -n +1 *.txt) > "$ROOT/dist/licenses.txt"
