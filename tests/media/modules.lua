script_name = "Module test"
local re, unicode, lfs, bit = require "aegisub.re", require "aegisub.unicode", require "lfs", require "bit"
local lpeg, util = require "lpeg", require "aegisub.util"
aegisub.register_macro("Module test", "", function(subs, sel)
	local out = {}
	local function t(name, f) local ok, r = pcall(f); out[#out+1] = name .. "=" .. tostring(r) end
	t("sub", function() return re.sub("abc 123 def 45", "[0-9]+", function(m) return "<" .. m .. ">" end) end)
	t("subs", function() return re.sub("aXbX", "x", "-", re.ICASE) end)
	t("match", function() local m = re.match("key: value", "(\\w+): (\\w+)"); return #m .. m[2].str .. m[3].str .. m[3].first .. "-" .. m[3].last end)
	t("find", function() return #re.find("a1b2c3", "[0-9]") end)
	t("split", function() return table.concat(re.split("a,b;c", "[,;]"), "|") end)
	t("badre", function() return (pcall(re.compile, "(")) end)
	t("upper", function() return unicode.to_upper_case("straße é") end)
	t("len", function() return unicode.len("Ελληνικά") end)
	t("bit", function() return bit.bor(1, 6) .. "," .. bit.bxor(0xFF, 0x0F) .. "," .. bit.tohex(255) .. "," .. bit.lshift(1, 31) end)
	t("lfs", function() return lfs.attributes("/usr/share/aegisub/automation", "mode") .. tostring(lfs.attributes("/nope", "mode")) end)
	t("dir", function() local n = 0; for f in lfs.dir("/usr/share/aegisub/automation/autoload") do n = n + 1 end; return n end)
	t("lpeg", function() return lpeg.match(lpeg.R("09")^1, "123abc") end)
	t("pack", function() return table.pack(1, nil, 3).n end)
	t("goto", function() local n = 0; for i = 1, 4 do if i == 2 then goto continue end; n = n + i; ::continue:: end; return n end)
	-- The label right after a call is the usual way to write it
	t("label", function()
		local s = ""
		local function add(x) s = s .. x end
		::continue:: do ::continue:: end -- the name can be used again in a block
		for i = 1, 4 do
			if i == 2 then goto continue end
			add(i)
			::continue::
		end
		local f
		for i = 1, 1 do
			local name, tries = "|", 0
			::retry::
			if tries > 0 then break end
			f = function() return name end
			tries = tries + 1
			goto retry
		end
		local a, b, c, d, e, g, h = 1, 2, 3, 4, 5, 6, 7
		s = s .. f
		() -- LuaJIT doesn't mind the line break
		return s
	end)
	-- What LuaJIT with Lua 5.2 compatibility has beyond Lua 5.1
	t("lua52", function()
		local name = os.tmpname()
		local f = io.open(name, "w"); f:write("one\ntwo\n"); f:close()
		f = io.open(name); local all = f:read("a"):gsub("\n", "|"); f:close()
		for a, b in io.lines(name, 1, 2) do all = all .. a .. b; break end
		os.remove(name)
		local ok, reason, code = os.execute("no-such-program")
		local x, y = 1, 2
		local function getx() return x end
		local function gety() return y end
		debug.upvaluejoin(getx, 1, gety, 1)
		return table.concat({ all, tostring(ok), reason, code, load("return v", "n", "t", { v = 6 })(), tostring(load("return 1", "n", "b")),
			type(require("ffi").new("int")), string.format("%x %d", -1, 3e9), ("a b"):match("%g+"), rawlen(setmetatable({ 1 }, { __len = error })),
			getx(), tostring(select(2, coroutine.running())), "\u{20AC}", type(select(2, pcall(assert, false, {}))) }, ",")
	end)
	t("yutils", function() return table.concat({require("Yutils").shape.bounding("m 0 0 l 30 0 30 20 0 20")}, ",") end)
	-- Text turned into a shape has to cover the same area as the text itself
	t("fonts", function()
		local ffi, decode = require("ffi"), require("Yutils").decode
		ffi.cdef [[
			typedef struct { int x, y; unsigned w, h; uint32_t hash; uint8_t solid; } SI_Rect;
			void *si_init(int, int, const char *, const char *);
			int si_setScript(void *, const char *, size_t);
			int si_calculateBounds(void *, SI_Rect *, const int32_t *, const uint32_t);
			void si_cleanup(void *);
		]]
		local SI = ffi.load("/libSubInspector.so")
		local state, off = ffi.gc(SI.si_init(1920, 1080, nil, nil), SI.si_cleanup), 0
		local function bounds(style, text)
			local script = "[Script Info]\nPlayResX: 1920\nPlayResY: 1080\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, Bold, Italic, Underline, ScaleX, ScaleY, Alignment\n" ..
				"Style: T," .. style .. ",7\n[Events]\nFormat: Start, End, Style, Text\nDialogue: 0:00:00.00,0:00:09.00,T,{\\bord0\\shad0\\pos(100,100)" .. text
			SI.si_setScript(state, script, #script)
			local rects = ffi.new("SI_Rect[?]", 1)
			SI.si_calculateBounds(state, rects, ffi.new("int32_t[1]", 1000), 1)
			local r = rects[0]
			return { r.x, r.y, r.x + r.w, r.y + r.h }
		end
		for _, s in ipairs { { "Arial" }, { "Liberation Serif", true }, { "Courier New", false, true, false, 120, 80 }, { "Missing", true, false, true } } do
			local bold, italic, underline, x, y = s[2] or false, s[3] or false, s[4] or false, s[5] or 100, s[6] or 100
			local font = decode.create_font(s[1], bold, italic, underline, false, 90, x / 100, y / 100)
			for _, text in ipairs { "AVAToy gjp", "Größe Ελλ", "fi שלום ab" } do
				local a = bounds(("%s,90,&H00FFFFFF,%d,%d,%d,%d,%d"):format(s[1], bold and -1 or 0, italic and -1 or 0, underline and -1 or 0, x, y), "}" .. text)
				local b = bounds("Arial,20,&H00FFFFFF,0,0,0,100,100", "\\p1}" .. font.text_to_shape(text))
				for i = 1, 4 do off = math.max(off, math.abs(a[i] - b[i])) end
				if a[3] - a[1] < 100 then return "nothing rendered" end
			end
		end
		return off <= 3 and #decode.list_fonts() == 24 and "ok" or off
	end)
	t("clipper", function()
		local clipper = require("clipper2.clipper2") -- through a metatype on C structs
		local function square(x, y)
			local path, paths = clipper.path.new(), clipper.paths.new()
			path:push({ x = x, y = y }, { x = x + 10, y = y }, { x = x + 10, y = y + 10 }, { x = x, y = y + 10 })
			paths:add(path)
			return paths
		end
		local result, area = square(0, 0):union(square(5, 5)):get(1), 0
		for i = 1, result:len() do
			local a, b = result:get(i), result:get(i % result:len() + 1)
			area = area + (a.x * b.y - b.x * a.y) / 2
		end
		return math.abs(area)
	end)
	t("ffi", function()
		local ffi = require("ffi")
		ffi.cdef "typedef int (*callback)(int); typedef struct { callback f; } holder; char *getenv(const char *);"
		local holder = ffi.new("holder", { ffi.cast("callback", function(n) return n + 1 end) })
		collectgarbage()
		local result = holder.f(41)
		holder.f:free()
		return result .. tostring(ffi.C.getenv("NOPE") == nil)
	end)
	t("insert", function() local ok, message = pcall(subs.insert, 999, subs[1]); return tostring(ok) .. message:match("%((.*)%)") end)
	local l = subs[sel[1]]; l.text = table.concat(out, ";"); subs[sel[1]] = l; aegisub.set_undo_point("Module test"); return sel
end)
