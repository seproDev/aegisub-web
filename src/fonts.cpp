// Fonts installed on the user's computer. The page (fonts.js) knows their names,
// and copies those which are needed into the virtual filesystem.

#include "web/fonts.h"

#include <emscripten.h>
#include <emscripten/threading.h>
#include <fontconfig/fontconfig.h>
#include <fontconfig/fcfreetype.h>
#include <unicode/uscript.h>
#include <unicode/utf8.h>
#include <wx/app.h>

#include <atomic>
#include <future>
#include <mutex>
#include <set>

void aegisub_lua_fonts_changed();

namespace {
std::mutex mutex;
std::set<std::string> requested; ///< what doesn't have to be asked for again
std::set<std::string> waited;    ///< the same for WaitForFont()
std::string installed;           ///< families, one per line
std::atomic<int> version{0};

/// @param names One per line
void request(std::string const& names, std::promise<bool> *result) {
	MAIN_THREAD_ASYNC_EM_ASM({
		const result = $1;
		const names = UTF8ToString($0);
		_free($0);
		Module.fonts.request(names.split('\n'), !result).catch((e) => { console.error(e); return 0; }).then((added) => Module._aegisub_fonts_requested(result, added));
	}, strdup(names.c_str()), result);
}

/// Fonts for other writing systems are needed whatever font the subtitles ask for: libass
/// looks for characters it lacks in the others, but only finds those which are there
/// @return A name for fonts.js, or null if the built-in fonts have the character
const char *writing_system(UChar32 c) {
	UErrorCode err = U_ZERO_ERROR;
	const auto script = uscript_getScript(c, &err);
	switch (script) {
	case USCRIPT_LATIN: case USCRIPT_GREEK: case USCRIPT_CYRILLIC: case USCRIPT_INVALID_CODE: return nullptr;
	case USCRIPT_COMMON: case USCRIPT_INHERITED:
		if ((c >= 0x3000 && c < 0x3100) || (c >= 0xFF00 && c < 0xFFF0)) return "Han"; // punctuation
		return c >= 0x2600 && c != 0x266A && c != 0x266B ? "Symbols 2" : nullptr; // notes are built in
	default: return uscript_getName(script);
	}
}
}

void RequestFontsOf(std::string_view script) {
	std::set<std::string> names;
	auto add = [&](std::string_view name) {
		if (name.starts_with('@')) name.remove_prefix(1); // for vertical text
		if (!name.empty()) names.emplace(name);
	};
	for (size_t start = 0; start < script.size(); ) {
		const size_t end = std::min(script.find('\n', start), script.size());
		auto line = script.substr(start, end - start);
		start = end + 1;
		if (line.starts_with("Style:")) {
			const size_t from = line.find(',') + 1;
			if (from) add(line.substr(from, line.find(',', from) - from));
		}
		else if (line.starts_with("Dialogue:")) {
			for (size_t i = 0; i < line.size(); ) {
				if (line[i] == '\\' && line.substr(i + 1, 2) == "fn")
					add(line.substr(i + 3, line.find_first_of("\\}", i + 3) - i - 3));
				UChar32 c;
				U8_NEXT(line.data(), i, line.size(), c);
				if (c < 0x80) continue;
				if (auto name = writing_system(c)) names.insert(std::string("writing:") + name);
			}
		}
	}
	if (names.contains("writing:Hiragana") || names.contains("writing:Katakana")) names.erase("writing:Han");

	std::string joined;
	{
		std::lock_guard lock(mutex);
		for (auto const& name : names)
			if (requested.insert(name).second) joined += name + "\n";
	}
	if (!joined.empty()) request(joined, nullptr);
}

bool WaitForFont(std::string const& name) {
	if (emscripten_is_main_browser_thread()) return false;
	{
		std::lock_guard lock(mutex);
		if (installed.empty() || waited.contains(name)) return false;
	}
	std::promise<bool> result;
	auto future = result.get_future();
	request(name, &result);
	const bool added = future.get();
	std::lock_guard lock(mutex);
	waited.insert(name);
	return added;
}

agi::signal::Signal<>& FontsChanged() {
	static agi::signal::Signal<> signal;
	return signal;
}

int FontsVersion() { return version; }

extern "C" {
/// Files were added to a font directory
EMSCRIPTEN_KEEPALIVE void aegisub_fonts_changed() {
	++version;
	aegisub_lua_fonts_changed();
	if (wxTheApp) wxTheApp->CallAfter([] { FontsChanged()(); });
}

EMSCRIPTEN_KEEPALIVE void aegisub_fonts_requested(void *result, int added) {
	if (added) aegisub_fonts_changed();
	if (result) static_cast<std::promise<bool> *>(result)->set_value(added > 0);
}

/// Name of the first font in a file
EMSCRIPTEN_KEEPALIVE const char *aegisub_font_family(const char *path) {
	static std::string result;
	result.clear();
	int count;
	FcChar8 *family;
	if (FcPattern *font = FcFreeTypeQuery(reinterpret_cast<const FcChar8 *>(path), 0, nullptr, &count)) {
		if (FcPatternGetString(font, FC_FAMILY, 0, &family) == FcResultMatch) result = reinterpret_cast<char *>(family);
		FcPatternDestroy(font);
	}
	return result.c_str();
}

EMSCRIPTEN_KEEPALIVE int aegisub_has_font(const char *name) { return HasFont(name); }

/// The user allowed using the installed fonts
EMSCRIPTEN_KEEPALIVE void aegisub_fonts_installed(const char *families) {
	{
		std::lock_guard lock(mutex);
		installed = families;
		requested.clear();
		waited.clear();
	}
	aegisub_fonts_changed(); // has the open script ask for its fonts again
}

/// Names of the fonts subtitles can use, for wxFontEnumerator
char *wxWasmListFonts() {
	auto names = FontFamilies();
	std::lock_guard lock(mutex);
	for (size_t start = 0, end; (end = installed.find('\n', start)) != std::string::npos; start = end + 1)
		names.insert(installed.substr(start, end - start));

	std::string joined;
	for (auto const& name : names) joined += name + "\n";
	return strdup(joined.c_str());
}
}
