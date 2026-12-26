# Aegisub-web

What if [Aegisub](https://github.com/TypesettingTools/Aegisub), but in a web browser?

This project ports Aegisub to run in WASM, mostly made possible by [this](https://github.com/PCBJam/wxWidgets/tree/wasm-port) wxWidgets WASM port.

I did test this somewhat, but I would not do any serious work in this. Performance is expectedly worse than running natively and there are probably some UI quirks.
Overall it seems to work quite well though.

Two oddities worth mentioning:
- [DepCtrl](https://github.com/TypesettingTools/DependencyControl) is installed, but all scripts run in patched Lua 5.1 instead of LuaJIT. Some common libraries (like those needed for ILL) are built in, but shelling out to x264/ffmpeg and other scripts that need native code will not work.
- For system fonts to be available a Chromium based browser needs to be used ([ref](https://developer.mozilla.org/en-US/docs/Web/API/Local_Font_Access_API))

There are no plans to maintain this long term. If there are critical bugs open an issue here, not upstream.

The implementation was mostly done by Claude. Clanker text below:

____________________

## Using it

Needs Chrome or Edge 137, Firefox 153, Safari 27, or anything newer. Safari itself is untested, only its engine.

- **Open files** from the menus, or drop them on the page. Drop subtitles together with their video, so that Aegisub finds the video.
- **Save** writes back to the original file in Chrome and Edge. In Firefox and Safari it downloads a copy instead.
- **Fonts**: in Chrome and Edge, choose *Use installed fonts* when asked. In other browsers, drop `.ttf`, `.otf` or `.ttc` files on the page; they are remembered. Liberation Sans, Serif and Mono are built in and stand in for Arial, Times New Roman and Courier New.
- **Automation scripts**: DependencyControl is built in; install scripts through *Automation > DependencyControl > Install Script*. You can also drop `.lua` and `.moon` files, folders or zip archives on the page, or use *Install...* in the Automation Manager.
- **Settings, styles, scripts, hotkeys, autosaves** are kept in the browser's storage for the site.

### Differences from the desktop version

- The patched Lua 5.1 behaves like LuaJIT with Lua 5.2 compatibility, including `goto`, `bit` and `ffi`. These don't work: `coroutine.yield` inside `pcall`, iterators and metamethods, 64 bit numbers written as `10LL`, `string.buffer`, and bit fields in `ffi`.
- These native libraries are built in for scripts: Clipper and Clipper2 (for ILL and ZF), SubInspector, FreeType, fontconfig, lodepng, giflib and TurboJPEG. `src/native_libs.cpp` lists the functions scripts can call.
- An installed font may not be found if the subtitles use its translated name, such as `ＭＳ ゴシック` for MS Gothic. Aegisub then says that the font is missing; drop its file on the page to use it.
- Fonts in a format only macOS can draw, such as PingFang SC, are replaced.
- There is no built-in font for Chinese, Japanese or Korean.
- The colour picker's eyedropper only works in Chrome and Edge.
- Video decodes more slowly, so 4K may not play in real time.
- Recently used files are forgotten when the page is reloaded.
- Only the English spell checking dictionary is included.

## Building

On Linux with `git`, `curl`, `patch`, `unzip`, `make`, `cmake`, `meson`, `ninja`, `gcc`, `g++`, `gperf`, `gettext`, `pkg-config` and Python 3:

```sh
./scripts/build.sh          # downloads the sources and the Emscripten SDK, about 4 GB on disk once built
python3 scripts/serve.py    # http://localhost:8421
```

The build runs 12 jobs at once; set `JOBS` to change that. `./scripts/dev.sh` rebuilds after a change to Aegisub or `src/`, `./scripts/dev.sh wx` after a change to wxWidgets. Tests need `pnpm install`, `pnpm exec playwright install chromium firefox` and `ffmpeg` to create the test clip; then run `pnpm test`.

### Hosting

Serve `dist/` over https. These headers are needed for threads:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

Where they can't be set, `isolation.js` adds them by itself, with a service worker. Compress `.wasm`, `.data` and `.dat` files: the download goes from about 51 MB to 20 MB with gzip. Files in `dist/v/` never change, so they can be cached forever.

DependencyControl downloads most scripts from `raw.githubusercontent.com`, which works. Web pages can't download GitHub release files. If scripts need them, set `downloadProxy` in `web/page.js` before building, for example to `https://example.com/fetch?url=`; it is used when a direct download fails. Limit the proxy to the addresses you expect, or anyone can use it for anything.

## How it works

| | |
|---|---|
| `patches/aegisub.patch` | Build support and the few places where Aegisub needs a web version of something |
| `patches/wxwidgets.patch` | Fixes and native file pickers for [PCBJam's WebAssembly port of wxWidgets](https://github.com/PCBJam/wxWidgets), which draws controls as HTML elements |
| `patches/emscripten.patch` | Fixes to WasmFS, Emscripten's file system |
| `patches/lua.patch`, `patches/cffi-lua.patch` | What scripts expect from LuaJIT, such as Lua 5.2 features and comparing C pointers to `nil` |
| `patches/ffms2.patch` | Converts video frames to RGB on several threads |
| `src/scheduler.js` | Lets C++ wait for the browser (dialogs, clipboard) through JSPI, with a separate stack per suspended call |
| `src/files.js` | Opening, saving, drag and drop, and persistent storage |
| `src/scripts.js` | Installing automation scripts |
| `src/fonts.js`, `src/fonts.cpp` | Makes installed fonts available to Aegisub when subtitles use them |
| `src/text_input.js`, `src/text_input.cpp` | Input methods and dead keys for the text editor, which is drawn on a canvas |
| `src/blob_file.js`, `src/blob_file.cpp` | Reads large files and installed fonts on demand instead of loading them into memory |
| `src/threads.js` | Keeps a few threads ready, as browsers can't start them while the main thread waits |
| `src/gl1.cpp` | The part of OpenGL 1.x Aegisub draws video with, on WebGL |
| `src/audio_player_web.cpp` | Audio output through an AudioWorklet reading from shared memory |
| `src/lua_ffi.cpp` | What LuaJIT has beyond Lua 5.1. The `ffi` module is [cffi-lua](https://github.com/q66/cffi-lua) |
| `src/native_libs.cpp` | The C functions scripts can call through `ffi`, among them parts of libc and of libcurl on top of the browser's requests |
| `src/lua_fonts.cpp` | The parts of Pango and Cairo that Yutils uses, on HarfBuzz |

To change Aegisub, wxWidgets, FFMS2, Lua or cffi-lua, edit the checkout in `third_party/` and write the change back to `patches/` with `./scripts/export-patches.sh`.

`python3 scripts/symbolize.py < trace.txt` puts function names into a stack trace copied from the browser console. It needs the build the trace came from.

## License

The code in this repository is under the [MIT license](LICENSE), except for the files in `patches/`: each is under the license of the project it changes.

Aegisub's source code is under several BSD-style licenses, mostly BSD and ISC; see its [LICENCE](https://github.com/TypesettingTools/Aegisub/blob/master/LICENCE) and the individual files. The built program also contains libraries under other licenses, among them FFmpeg, FriBidi, libiconv and parts of the wxWidgets port under the LGPL. The parts of Aegisub and FFmpeg under the GPL are not built in. The build puts all license texts into `dist/licenses.txt`, which the About dialog links to.
