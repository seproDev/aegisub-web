// Yutils measures text and converts it to shapes with Pango and Cairo on Linux. This
// provides the functions it calls, on top of HarfBuzz.
//
// Text is laid out as libass does it rather than as Pango would, so that the
// results match the rendered subtitles: with the line metrics Windows uses, no
// kerning, and no joined letters if there is spacing between them.

#include "lua_ffi.h"
#include "web/fonts.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <tuple>
#include <vector>

#include <fontconfig/fontconfig.h>
#include <fribidi.h>
#include <hb.h>
#include <hb-ot.h>
#include <unicode/ubidi.h>

namespace {
template<auto destroy> struct Deleter { template<typename T> void operator()(T *p) const { destroy(p); } };
using Pattern = std::unique_ptr<FcPattern, Deleter<FcPatternDestroy>>;
using FontSet = std::unique_ptr<FcFontSet, Deleter<FcFontSetDestroy>>;
using ObjectSet = std::unique_ptr<FcObjectSet, Deleter<FcObjectSetDestroy>>;

const FcChar8 *fc(const char *s) { return reinterpret_cast<const FcChar8 *>(s); }
const FcChar8 *fc(std::string const& s) { return fc(s.c_str()); }

// All sizes are relative to the size of the em square
struct Face {
	std::unique_ptr<hb_font_t, Deleter<hb_font_destroy>> font;
	double upem = 1, ascent = 0, descent = 0;
	bool postscript = false; // outlines run in the other direction
	double height() const { return ascent + descent; }
	double metric(hb_ot_metrics_tag_t tag) const {
		hb_position_t value = 0;
		hb_ot_metrics_get_position(font.get(), tag, &value);
		return value / upem;
	}
};
using FacePtr = std::shared_ptr<const Face>;

FacePtr open_face(std::tuple<std::string, int, bool, bool> const& key, FcPattern *pattern) {
	auto const& [file, index, bold, italic] = key;
	int weight = FC_WEIGHT_NORMAL, slant = FC_SLANT_ROMAN;
	FcPatternGetInteger(pattern, FC_WEIGHT, 0, &weight);
	FcPatternGetInteger(pattern, FC_SLANT, 0, &slant);

	auto blob = hb_blob_create_from_file(file.c_str());
	auto hb_face = hb_face_create(blob, index & 0xFFFF);
	hb_blob_destroy(blob);
	auto face = std::make_shared<Face>();
	auto font = hb_font_create(hb_face);
	face->font.reset(font);
	hb_face_destroy(hb_face);
	if (!hb_face_get_glyph_count(hb_face)) return nullptr;

	for (auto tag : {HB_TAG('C','F','F',' '), HB_TAG('C','F','F','2')}) {
		auto table = hb_face_reference_table(hb_face, tag);
		face->postscript |= hb_blob_get_length(table) > 0;
		hb_blob_destroy(table);
	}
	if (index >> 16) hb_font_set_var_named_instance(font, (index >> 16) - 1);
	// The same as ass_font.c does for fonts without such a style
	if (bold && FcWeightToOpenType(weight) + 150 < 700) hb_font_set_synthetic_bold(font, 1 / 64.f, 1 / 64.f, true);
	if (italic && slant == FC_SLANT_ROMAN) hb_font_set_synthetic_slant(font, face->postscript ? 0x2d24 / 65536.f : 0x5700 / 65536.f);

	face->upem = hb_face_get_upem(hb_face);
	face->ascent = face->metric(HB_OT_METRICS_TAG_HORIZONTAL_CLIPPING_ASCENT);
	face->descent = face->metric(HB_OT_METRICS_TAG_HORIZONTAL_CLIPPING_DESCENT);
	if (face->height() == 0) {
		hb_font_extents_t extents;
		hb_font_get_h_extents(font, &extents);
		face->ascent = extents.ascender / face->upem;
		face->descent = -extents.descender / face->upem;
	}
	return face->height() > 0 ? face : nullptr;
}

/// The fonts there are at one time
class Fonts {
	std::unique_ptr<FcConfig, Deleter<FcConfigDestroy>> config{FcInitLoadConfigAndFonts()};
	std::mutex mutex;
	std::map<std::tuple<std::string, bool, bool, hb_codepoint_t>, FacePtr> found;
	std::map<std::tuple<std::string, int, bool, bool>, FacePtr> opened;

	/// The same object for the same font, as text is split where the font changes
	FacePtr open(FcPattern *pattern, bool bold, bool italic) {
		FcChar8 *file;
		int index = 0;
		if (FcPatternGetString(pattern, FC_FILE, 0, &file) != FcResultMatch) return nullptr;
		FcPatternGetInteger(pattern, FC_INDEX, 0, &index);
		auto [it, added] = opened.try_emplace({reinterpret_cast<char *>(file), index, bold, italic});
		if (added) it->second = open_face(it->first, pattern);
		return it->second;
	}

public:
	bool exists(const char *object, std::string const& name) const {
		Pattern pattern(FcPatternCreate());
		FcPatternAddString(pattern.get(), object, fc(name));
		ObjectSet objects(FcObjectSetBuild(FC_FILE, nullptr));
		FontSet found(FcFontList(config.get(), pattern.get(), objects.get()));
		return found && found->nfont;
	}

	std::set<std::string> families() const {
		Pattern all(FcPatternCreate());
		ObjectSet objects(FcObjectSetBuild(FC_FAMILY, nullptr));
		FontSet fonts(FcFontList(config.get(), all.get(), objects.get()));
		std::set<std::string> names;
		for (int i = 0; fonts && i < fonts->nfont; ++i) {
			FcChar8 *family;
			if (FcPatternGetString(fonts->fonts[i], FC_FAMILY, 0, &family) == FcResultMatch)
				names.insert(reinterpret_cast<char *>(family));
		}
		return names;
	}

	/// @param character If not 0, find a substitute which has it
	FacePtr find(std::string family, bool bold, bool italic, hb_codepoint_t character = 0) {
		std::lock_guard lock(mutex);
		auto [it, added] = found.try_emplace({family, bold, italic, character});
		if (!added) return it->second;

		if (family.starts_with('@')) family.erase(0, 1); // for vertical text
		if (!character && !exists(FC_FAMILY, family)) {
			// Subtitles may also use the name of a single style, which matching doesn't consider
			ObjectSet objects(FcObjectSetBuild(FC_FILE, FC_INDEX, FC_WEIGHT, FC_SLANT, nullptr));
			Pattern name(FcPatternCreate());
			FcPatternAddString(name.get(), FC_FULLNAME, fc(family));
			FontSet fonts(FcFontList(config.get(), name.get(), objects.get()));
			if (fonts && fonts->nfont) return it->second = open(fonts->fonts[0], bold, italic);
		}

		Pattern pattern(FcPatternCreate());
		if (character) {
			auto characters = FcCharSetCreate();
			FcCharSetAddChar(characters, character);
			FcPatternAddCharSet(pattern.get(), FC_CHARSET, characters);
			FcCharSetDestroy(characters);
			family = "sans-serif";
		}
		FcPatternAddString(pattern.get(), FC_FAMILY, fc(family));
		FcPatternAddInteger(pattern.get(), FC_WEIGHT, bold ? FC_WEIGHT_BOLD : FC_WEIGHT_NORMAL);
		FcPatternAddInteger(pattern.get(), FC_SLANT, italic ? FC_SLANT_ITALIC : FC_SLANT_ROMAN);
		FcPatternAddBool(pattern.get(), FC_OUTLINE, FcTrue);
		if (!character) { // the last resort for a font there isn't
			FcValue fallback{FcTypeString, {.s = fc("sans-serif")}};
			FcPatternAddWeak(pattern.get(), FC_FAMILY, fallback, FcTrue);
		}
		FcConfigSubstitute(config.get(), pattern.get(), FcMatchPattern);
		FcDefaultSubstitute(pattern.get());
		FcResult result;
		Pattern match(FcFontMatch(config.get(), pattern.get(), &result));
		if (match) it->second = open(match.get(), bold, italic);
		return it->second;
	}
};

std::mutex fonts_mutex;
std::shared_ptr<Fonts> current_fonts;

std::shared_ptr<Fonts> get_fonts() {
	std::lock_guard lock(fonts_mutex);
	if (!current_fonts) current_fonts = std::make_shared<Fonts>();
	return current_fonts;
}

/// The fonts there are, with this one if it is installed on the computer
std::shared_ptr<Fonts> get_fonts(const char *family) {
	if (*family == '@') ++family;
	if (!HasFont(family)) WaitForFont(family);
	return get_fonts();
}

// ---- layout ----

struct Path {
	enum Type { Move, Line, Curve, Close }; // cairo_path_data_type_t
	std::vector<std::pair<Type, std::vector<double>>> ops;
	double x = 0, y = 0, scale = 1; // where the next glyph goes; y points down

	void add(Type type, std::initializer_list<float> points) {
		std::vector<double> out;
		for (auto p = points.begin(); p != points.end(); p += 2) {
			out.push_back(x + p[0] * scale);
			out.push_back(y - p[1] * scale);
		}
		ops.emplace_back(type, std::move(out));
	}
};

hb_draw_funcs_t *draw_funcs() {
	static auto funcs = [] {
		auto f = hb_draw_funcs_create();
		hb_draw_funcs_set_move_to_func(f, [](hb_draw_funcs_t *, void *p, hb_draw_state_t *, float x, float y, void *) {
			static_cast<Path *>(p)->add(Path::Move, {x, y});
		}, nullptr, nullptr);
		hb_draw_funcs_set_line_to_func(f, [](hb_draw_funcs_t *, void *p, hb_draw_state_t *, float x, float y, void *) {
			static_cast<Path *>(p)->add(Path::Line, {x, y});
		}, nullptr, nullptr);
		// Without a function for quadratic curves HarfBuzz converts them
		hb_draw_funcs_set_cubic_to_func(f, [](hb_draw_funcs_t *, void *p, hb_draw_state_t *, float x1, float y1, float x2, float y2, float x, float y, void *) {
			static_cast<Path *>(p)->add(Path::Curve, {x1, y1, x2, y2, x, y});
		}, nullptr, nullptr);
		hb_draw_funcs_set_close_path_func(f, [](hb_draw_funcs_t *, void *p, hb_draw_state_t *, void *) {
			static_cast<Path *>(p)->add(Path::Close, {});
		}, nullptr, nullptr);
		hb_draw_funcs_make_immutable(f);
		return f;
	}();
	return funcs;
}

struct Options {
	bool bold, italic, underline, strikeout;
	double spacing;
};

struct Run {
	int start, end;
	FacePtr face;
	hb_script_t script;
	FriBidiLevel level;
};

std::vector<Run> split_runs(std::vector<FriBidiChar> const& text, FacePtr const& main, std::string const& family, Options const& options) {
	int length = text.size();
	std::vector<FriBidiCharType> types(length);
	std::vector<FriBidiBracketType> brackets(length);
	std::vector<FriBidiLevel> levels(length);
	FriBidiParType direction = FRIBIDI_PAR_LTR;
	fribidi_get_bidi_types(text.data(), length, types.data());
	fribidi_get_bracket_types(text.data(), length, types.data(), brackets.data());
	if (!fribidi_get_par_embedding_levels_ex(types.data(), brackets.data(), length, &direction, levels.data()))
		std::fill(levels.begin(), levels.end(), 0);

	auto fonts = get_fonts();
	auto unicode = hb_unicode_funcs_get_default();
	std::vector<Run> runs;
	for (int i = 0; i < length; ++i) {
		auto previous = runs.empty() ? nullptr : &runs.back();
		auto script = hb_unicode_script(unicode, text[i]);
		if (previous && (script == HB_SCRIPT_COMMON || script == HB_SCRIPT_INHERITED)) script = previous->script;

		auto category = hb_unicode_general_category(unicode, text[i]);
		bool joins = category == HB_UNICODE_GENERAL_CATEGORY_NON_SPACING_MARK || category == HB_UNICODE_GENERAL_CATEGORY_FORMAT;
		hb_codepoint_t glyph;
		auto face = main;
		if (joins && previous) face = previous->face;
		else if (!hb_font_get_nominal_glyph(main->font.get(), text[i], &glyph)) {
			auto substitute = fonts->find(family, options.bold, options.italic, text[i]);
			if (substitute && hb_font_get_nominal_glyph(substitute->font.get(), text[i], &glyph)) face = substitute;
		}

		if (previous && !options.spacing && previous->face == face && previous->level == levels[i] &&
			(previous->script == script || previous->script == HB_SCRIPT_COMMON)) {
			previous->end = i + 1;
			previous->script = script;
		}
		else runs.push_back({i, i + 1, face, script, levels[i]});
	}

	// Put them in the order they are displayed in
	std::vector<UBiDiLevel> run_levels;
	for (auto const& run : runs) run_levels.push_back(run.level);
	std::vector<int32_t> order(runs.size());
	ubidi_reorderVisual(run_levels.data(), runs.size(), order.data());
	std::vector<Run> visual;
	for (auto i : order) visual.push_back(runs[i]);
	return visual;
}

void add_bar(Path& path, Face const& face, double width, double position, double size) {
	if (size <= 0 || width <= 0) return;
	float left = 0, right = width, top = position + size / 2, bottom = position - size / 2;
	if (face.postscript) std::swap(left, right);
	path.add(Path::Move, {left, bottom});
	path.add(Path::Line, {left, top});
	path.add(Path::Line, {right, top});
	path.add(Path::Line, {right, bottom});
	path.add(Path::Close, {});
}

/// Lays out one line. Adds its outline to path, if there is one, and moves that to the next line.
/// @return Width and height
std::pair<double, double> layout_line(std::vector<FriBidiChar> const& text, FacePtr const& main, std::string const& family, Options const& options, Path *path) {
	auto runs = split_runs(text, main, family, options);
	// Every font is scaled to the same line height
	auto scale = [&](Face const& face) { return main->height() / face.height(); };
	double ascent = runs.empty() ? main->ascent : 0, descent = runs.empty() ? main->descent : 0;
	for (auto const& run : runs) {
		ascent = std::max(ascent, run.face->ascent * scale(*run.face));
		descent = std::max(descent, run.face->descent * scale(*run.face));
	}

	const double top = path ? path->y : 0;
	const unsigned ligatures = options.spacing == 0;
	const hb_feature_t features[] = {
		{HB_TAG('k','e','r','n'), 0, HB_FEATURE_GLOBAL_START, HB_FEATURE_GLOBAL_END},
		{HB_TAG('l','i','g','a'), ligatures, HB_FEATURE_GLOBAL_START, HB_FEATURE_GLOBAL_END},
		{HB_TAG('c','l','i','g'), ligatures, HB_FEATURE_GLOBAL_START, HB_FEATURE_GLOBAL_END},
	};
	double x = 0;
	for (auto const& run : runs) {
		std::unique_ptr<hb_buffer_t, Deleter<hb_buffer_destroy>> buffer(hb_buffer_create());
		hb_buffer_add_utf32(buffer.get(), text.data() + run.start, run.end - run.start, 0, run.end - run.start);
		hb_buffer_set_direction(buffer.get(), run.level & 1 ? HB_DIRECTION_RTL : HB_DIRECTION_LTR);
		hb_buffer_set_script(buffer.get(), run.script);
		hb_buffer_set_language(buffer.get(), hb_language_from_string("en", -1));
		hb_buffer_guess_segment_properties(buffer.get());
		hb_shape(run.face->font.get(), buffer.get(), features, std::size(features));

		unsigned count;
		auto glyphs = hb_buffer_get_glyph_infos(buffer.get(), &count);
		auto positions = hb_buffer_get_glyph_positions(buffer.get(), &count);
		const double unit = scale(*run.face) / run.face->upem;
		const double start = x;
		for (unsigned i = 0; i < count; ++i) {
			if (path) {
				path->x = x + positions[i].x_offset * unit;
				path->y = top + ascent - positions[i].y_offset * unit;
				path->scale = unit;
				hb_font_draw_glyph(run.face->font.get(), glyphs[i].codepoint, draw_funcs(), path);
			}
			// Widths are rounded to pixels at a font size of 256
			const double advance = hb_font_get_glyph_h_advance(run.face->font.get(), glyphs[i].codepoint);
			const double pixel = main->height() / 256;
			x += positions[i].x_advance * unit + std::round(advance * unit / pixel) * pixel - advance * unit;
		}
		const double end = x;
		x += options.spacing;

		if (path && (options.underline || options.strikeout)) {
			path->x = start;
			path->y = top + ascent;
			path->scale = scale(*run.face);
			const double width = (end - start) / path->scale;
			if (options.underline)
				add_bar(*path, *run.face, width, run.face->metric(HB_OT_METRICS_TAG_UNDERLINE_OFFSET), run.face->metric(HB_OT_METRICS_TAG_UNDERLINE_SIZE));
			if (options.strikeout)
				add_bar(*path, *run.face, width, run.face->metric(HB_OT_METRICS_TAG_STRIKEOUT_OFFSET), run.face->metric(HB_OT_METRICS_TAG_STRIKEOUT_SIZE));
		}
	}
	if (path) path->y = top + ascent + descent;
	return {x, ascent + descent};
}

// ---- Lua side ----

// family, bold, italic -> ascent, descent
int font_metrics(lua_State *L) {
	double ascent = 0, descent = 0;
	if (auto face = get_fonts(luaL_checkstring(L, 1))->find(lua_tostring(L, 1), lua_toboolean(L, 2), lua_toboolean(L, 3))) {
		ascent = face->ascent;
		descent = face->descent;
	}
	else return luaL_error(L, "the font '%s' couldn't be opened", lua_tostring(L, 1));
	lua_pushnumber(L, ascent);
	lua_pushnumber(L, descent);
	return 2;
}

// family, bold, italic, underline, strikeout, spacing, text, whether to return the outline
// -> width, height, { { type, x, y, ... }, ... }
int text_layout(lua_State *L) {
	luaL_checkstring(L, 1);
	luaL_checknumber(L, 6);
	size_t length;
	const char *text = luaL_checklstring(L, 7, &length);
	bool opened = false;
	{
		// Lua's errors don't run destructors, so none may happen in here
		std::string family = lua_tostring(L, 1);
		Options options{!!lua_toboolean(L, 2), !!lua_toboolean(L, 3), !!lua_toboolean(L, 4), !!lua_toboolean(L, 5), lua_tonumber(L, 6)};
		if (auto face = get_fonts(family.c_str())->find(family, options.bold, options.italic)) {
			opened = true;
			std::vector<FriBidiChar> characters(length + 1);
			characters.resize(fribidi_charset_to_unicode(FRIBIDI_CHAR_SET_UTF8, text, length, characters.data()));

			Path path;
			double width = 0, height = 0;
			for (auto it = characters.begin();;) {
				auto end = std::find(it, characters.end(), '\n');
				auto [w, h] = layout_line({it, end}, face, family, options, lua_toboolean(L, 8) ? &path : nullptr);
				width = std::max(width, w);
				height += h;
				if (end == characters.end()) break;
				it = end + 1;
			}

			lua_pushnumber(L, width);
			lua_pushnumber(L, height);
			lua_createtable(L, path.ops.size(), 0);
			int n = 0;
			for (auto const& [type, points] : path.ops) {
				lua_createtable(L, points.size() + 1, 0);
				lua_pushinteger(L, type);
				lua_rawseti(L, -2, 1);
				for (size_t i = 0; i < points.size(); ++i) {
					lua_pushnumber(L, points[i]);
					lua_rawseti(L, -2, i + 2);
				}
				lua_rawseti(L, -2, ++n);
			}
		}
	}
	if (!opened) return luaL_error(L, "the font '%s' couldn't be opened", lua_tostring(L, 1));
	return 3;
}

const char *source = R"lua(
local metrics, layout = ...
local PANGO_SCALE = 1024
local pango = {}
local function object() return {} end
local function nothing() end
local function setter(field) return function(object, value) object[field] = value end end
local function attribute(field) return function(value) return { field, value } end end

pango.cairo_image_surface_create = object
pango.cairo_surface_destroy = nothing
function pango.cairo_create() return { x = 1, y = 1, saved = {}, path = {}, n = 0 } end
pango.cairo_destroy = nothing
function pango.cairo_save(c) c.saved[#c.saved + 1] = { c.x, c.y } end
function pango.cairo_restore(c) c.x, c.y = unpack(table.remove(c.saved)) end
function pango.cairo_scale(c, x, y) c.x, c.y = c.x * x, c.y * y end
function pango.cairo_new_path(c) c.path, c.n = {}, 0 end
function pango.cairo_copy_path(c) return { [0] = { status = 0, data = c.path, num_data = c.n } } end
pango.cairo_path_destroy = nothing

pango.pango_font_description_new = object
pango.pango_font_description_free = nothing
pango.pango_font_description_set_family = setter "family"
pango.pango_font_description_set_weight = setter "weight"
pango.pango_font_description_set_style = setter "style"
pango.pango_font_description_set_absolute_size = setter "size"

pango.pango_attr_list_new = object
pango.pango_attr_list_unref = nothing
function pango.pango_attr_list_insert(list, attribute) list[attribute[1]] = attribute[2] end
pango.pango_attr_underline_new = attribute "underline"
pango.pango_attr_strikethrough_new = attribute "strikeout"
pango.pango_attr_letter_spacing_new = attribute "spacing"

pango.pango_cairo_create_layout = object
pango.g_object_unref = nothing
function pango.pango_layout_set_font_description(l, font)
	l.font = { family = font.family, size = font.size, bold = (font.weight or 400) >= 600, italic = (font.style or 0) ~= 0 }
end
pango.pango_layout_set_attributes = setter "attributes"
function pango.pango_layout_set_text(l, text, length) l.text = length >= 0 and text:sub(1, length) or text end
function pango.pango_layout_get_context(l) return l end
function pango.pango_layout_get_font_description(l) return l.font end
function pango.pango_layout_get_spacing() return 0 end

function pango.pango_context_get_metrics(_, font)
	local ascent, descent = metrics(font.family, font.bold, font.italic)
	return { ascent = ascent * font.size, descent = descent * font.size }
end
pango.pango_font_metrics_unref = nothing
function pango.pango_font_metrics_get_ascent(m) return m.ascent end
function pango.pango_font_metrics_get_descent(m) return m.descent end

local function run(l, with_path)
	local font, attributes = l.font, l.attributes or {}
	-- Yutils scales everything so that the line height becomes the font size, as it
	-- is in subtitles. The spacing isn't meant to be affected.
	local ascent, descent = metrics(font.family, font.bold, font.italic)
	return layout(font.family, font.bold, font.italic, (attributes.underline or 0) ~= 0, attributes.strikeout,
		(attributes.spacing or 0) / font.size * (ascent + descent), l.text or "", with_path)
end

function pango.pango_layout_get_pixel_extents(l, ink, logical)
	if ink then error("the extents of the ink are not available in the web version of Aegisub", 2) end
	local width, height = run(l, false)
	local size = l.font.size / PANGO_SCALE
	logical[0] = { x = 0, y = 0, width = width * size, height = height * size }
end

function pango.pango_cairo_layout_path(c, l)
	local _, _, path = run(l, true)
	local x, y = c.x * l.font.size / PANGO_SCALE, c.y * l.font.size / PANGO_SCALE
	for _, op in ipairs(path) do
		local points = (#op - 1) / 2
		c.path[c.n] = { header = { type = op[1], length = points + 1 } }
		for i = 1, points do c.path[c.n + i] = { point = { x = op[i * 2] * x, y = op[i * 2 + 1] * y } } end
		c.n = c.n + points + 1
	end
end

return pango
)lua";
}

namespace agi::lua {
void push_pango(lua_State *L) {
	if (luaL_loadbuffer(L, source, strlen(source), "=pango")) lua_error(L);
	lua_pushcfunction(L, font_metrics);
	lua_pushcfunction(L, text_layout);
	lua_call(L, 2, 1);
}
}

void aegisub_lua_fonts_changed() {
	std::lock_guard lock(fonts_mutex);
	current_fonts.reset();
}

std::set<std::string> FontFamilies() { return get_fonts()->families(); }

bool HasFont(std::string const& name) {
	auto fonts = get_fonts();
	return fonts->exists(FC_FAMILY, name) || fonts->exists(FC_FULLNAME, name);
}
