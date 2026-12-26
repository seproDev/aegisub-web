// Aegisub's scripts are written for LuaJIT, which doesn't exist for WebAssembly. This
// adds what it has beyond plain Lua 5.1: the ffi module (from cffi-lua; native_libs.cpp
// has the functions it can call), the bit module, and library functions from Lua 5.2.

#include "lua_ffi.h"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <string>
#include <vector>

#include <emscripten.h>

extern "C" int luaopen_cffi(lua_State *L);

namespace agi::lua {
namespace {
const char *ffi_source = R"lua(
local cffi, pango = ...
local ffi = {}
for name, value in pairs(cffi) do ffi[name] = value end
ffi.os, ffi.arch = jit.os, jit.arch
function ffi.load(name, global)
	if tostring(name):find("^pangocairo") then return pango end
	return cffi.load(name, global)
end
-- cffi-lua doesn't know constants declared this way, or casts in the values of enums
function ffi.cdef(declarations, ...)
	declarations = declarations:gsub("static%s+const%s+[%w_%s]+%s([%w_]+)%s*=%s*([^;]+);", "enum { %1 = %2 };")
	declarations = declarations:gsub("enum%s*[%w_]*%s*%b{}", function(enum)
		return (enum:gsub("%(%s*[%a_][%w_ ]*%)%s*(['%d(])", "%1"))
	end)
	return cffi.cdef(declarations, ...)
end
-- Nor references to types it hasn't seen, which Aegisub's functions take
function ffi.cast(ctype, value)
	if type(ctype) == "string" then ctype = ctype:gsub("&", "*") end
	return cffi.cast(ctype, value)
end
-- The objects of the replacement for Pango are tables
function ffi.gc(object, finalizer)
	if type(object) == "table" then return object end
	return cffi.gc(object, finalizer)
end
return ffi
)lua";

int open_ffi(lua_State *L) {
	if (luaL_loadbuffer(L, ffi_source, strlen(ffi_source), "=ffi")) return lua_error(L);
	lua_pushcfunction(L, luaopen_cffi);
	lua_call(L, 0, 1);
	push_pango(L);
	lua_call(L, 2, 1);
	return 1;
}

// Bit operations work on 32-bit integers, with the arguments rounded and taken modulo 2^32
uint32_t arg(lua_State *L, int i) {
	double n = std::fmod(std::nearbyint(luaL_checknumber(L, i)), 4294967296.);
	return static_cast<uint32_t>(static_cast<int64_t>(n));
}
int ret(lua_State *L, uint32_t v) { lua_pushnumber(L, static_cast<int32_t>(v)); return 1; }

template<typename Op> int fold(lua_State *L, Op op) {
	uint32_t v = arg(L, 1);
	for (int i = 2; i <= lua_gettop(L); ++i) v = op(v, arg(L, i));
	return ret(L, v);
}

int bit_tohex(lua_State *L) {
	int n = luaL_optint(L, 2, 8);
	const char *digits = n < 0 ? "0123456789ABCDEF" : "0123456789abcdef";
	n = std::min(std::abs(n), 8);
	char buf[8];
	uint32_t v = arg(L, 1);
	for (int i = n; i-- > 0; v >>= 4) buf[i] = digits[v & 15];
	lua_pushlstring(L, buf, n);
	return 1;
}

const luaL_Reg bit_functions[] = {
	{"tobit", [](lua_State *L) { return ret(L, arg(L, 1)); }},
	{"bnot", [](lua_State *L) { return ret(L, ~arg(L, 1)); }},
	{"band", [](lua_State *L) { return fold(L, [](uint32_t a, uint32_t b) { return a & b; }); }},
	{"bor", [](lua_State *L) { return fold(L, [](uint32_t a, uint32_t b) { return a | b; }); }},
	{"bxor", [](lua_State *L) { return fold(L, [](uint32_t a, uint32_t b) { return a ^ b; }); }},
	{"lshift", [](lua_State *L) { return ret(L, arg(L, 1) << (arg(L, 2) & 31)); }},
	{"rshift", [](lua_State *L) { return ret(L, arg(L, 1) >> (arg(L, 2) & 31)); }},
	{"arshift", [](lua_State *L) { return ret(L, static_cast<int32_t>(arg(L, 1)) >> (arg(L, 2) & 31)); }},
	{"rol", [](lua_State *L) { return ret(L, __builtin_rotateleft32(arg(L, 1), arg(L, 2) & 31)); }},
	{"ror", [](lua_State *L) { return ret(L, __builtin_rotateright32(arg(L, 1), arg(L, 2) & 31)); }},
	{"bswap", [](lua_State *L) { return ret(L, __builtin_bswap32(arg(L, 1))); }},
	{"tohex", bit_tohex},
	{nullptr, nullptr}
};

// Library functions LuaJIT takes from Lua 5.2, which scripts rely on
const char *compat_source = R"lua(
local function nothing() end
-- Scripts look here for the operating system. The environment is modelled after
-- Linux; the architecture keeps them from picking native libraries built for it.
jit = {
	os = "Linux", arch = "wasm32", version = "Lua 5.1", version_num = 20100,
	status = function() return false end, on = nothing, off = nothing, flush = nothing,
	opt = { start = nothing },
}
local unpack, select, xpcall, rep, log = unpack, select, xpcall, string.rep, math.log
table.unpack = unpack
function table.pack(...) return { n = select("#", ...), ... } end
function string.rep(s, n, sep)
	if not sep or n < 2 then return rep(s, n) end
	return rep(s .. sep, n - 1) .. s
end
function math.log(x, base) return base and log(x) / log(base) or log(x) end
function _G.xpcall(f, handler, ...)
	local n, args = select("#", ...), { ... }
	return xpcall(function() return f(unpack(args, 1, n)) end, handler)
end
-- 64 bit integers from ffi
local tonumber = tonumber
function _G.tonumber(value, base)
	if type(value) == "cdata" then return require("ffi").tonumber(value) end
	return tonumber(value, base or 10)
end
local load_string = loadstring
function _G.load(chunk, name, mode, env)
	if type(chunk) == "function" then
		local parts, part = {}, chunk()
		while part and part ~= "" do
			parts[#parts + 1] = part
			part = chunk()
		end
		chunk, name = table.concat(parts), name or "=(load)"
	end
	if mode and not mode:find(chunk:sub(1, 1) == "\27" and "b" or "t") then
		return nil, "attempt to load chunk with wrong mode"
	end
	local f, err = load_string(chunk, name)
	if f and env then setfenv(f, env) end
	return f, err
end
loadstring = load
function table.move(from, first, last, to, target)
	target = target or from
	if to > first then for i = last - first, 0, -1 do target[to + i] = from[first + i] end
	else for i = 0, last - first do target[to + i] = from[first + i] end end
	return target
end
function package.searchpath(name, path, sep, rep)
	name = name:gsub("%" .. (sep or "."), rep or "/")
	local tried = ""
	for template in path:gmatch("[^;]+") do
		local file = template:gsub("%?", (name:gsub("%%", "%%%%")))
		local f = io.open(file)
		if f then f:close() return file end
		tried = tried .. "\n\tno file '" .. file .. "'"
	end
	return nil, tried
end
package.searchers = package.loaders
package.preload["table.new"] = function() return function() return {} end end
package.preload["table.clear"] = function() return function(t) for k in pairs(t) do t[k] = nil end end end
)lua";

// ---- os.execute ----
// There is no shell. The few commands scripts use for housekeeping are done here,
// everything else fails like a command that wasn't found.

std::vector<std::string> split_command(std::string const& command) {
	std::vector<std::string> words;
	std::string word;
	char quote = 0;
	bool any = false;
	for (char c : command) {
		if (quote) {
			if (c == quote) quote = 0;
			else word += c;
		}
		else if (c == '"' || c == '\'') { quote = c; any = true; }
		else if (c == ' ' || c == '\n' || c == '\t') {
			if (any || !word.empty()) words.push_back(std::move(word));
			word.clear();
			any = false;
		}
		else if (strchr(";&|`$<", c)) return {}; // more than one plain command
		else if (c == '>') { // output is discarded anyway, also with a number as in 2>/dev/null
			if (word.find_first_not_of("0123456789") == std::string::npos) word.clear();
			break;
		}
		else word += c;
	}
	if (any || !word.empty()) words.push_back(std::move(word));
	return words;
}

/// Objects from ffi have a type of their own in LuaJIT
int type_of(lua_State *L) {
	luaL_checkany(L, 1);
	if (lua_type(L, 1) == LUA_TUSERDATA && lua_getmetatable(L, 1)) {
		luaL_getmetatable(L, "cffi_cdata_handle");
		if (lua_istable(L, -1) && lua_rawequal(L, -1, -2)) {
			lua_pushliteral(L, "cdata");
			return 1;
		}
	}
	lua_pushstring(L, luaL_typename(L, 1));
	return 1;
}

int os_execute(lua_State *L) {
	if (lua_isnoneornil(L, 1)) { // asks whether there is a shell
		lua_pushboolean(L, false);
		return 1;
	}
	auto words = split_command(luaL_checkstring(L, 1));
	int result = 127;
	if (words.size() > 1) {
		std::error_code ec;
		bool failed = false, recursive = words[1].starts_with("-") && words[1].find('r') != std::string::npos;
		for (size_t i = 1; i < words.size(); ++i) {
			if (words[i].starts_with("-")) continue;
			if (words[0] == "mkdir") std::filesystem::create_directories(words[i], ec);
			else if (words[0] == "rm") recursive ? std::filesystem::remove_all(words[i], ec) : std::filesystem::remove(words[i], ec);
			else if (words[0] == "xdg-open")
				MAIN_THREAD_ASYNC_EM_ASM({
					const url = UTF8ToString($0);
					_free($0);
					if (/^https?:/i.test(url)) window.open(url, '_blank', 'noopener');
				}, strdup(words[i].c_str()));
			else { failed = true; break; }
			failed |= !!ec;
		}
		if (words[0] == "mkdir" || words[0] == "rm" || words[0] == "xdg-open") result = failed;
	}
	if (result) lua_pushnil(L);
	else lua_pushboolean(L, true);
	lua_pushliteral(L, "exit");
	lua_pushinteger(L, result);
	return 3;
}
}

void open_luajit_compat(lua_State *L) {
	luaL_register(L, "bit", bit_functions);
	lua_pop(L, 1);

	lua_getglobal(L, "package");
	lua_getfield(L, -1, "preload");
	lua_pushcfunction(L, open_ffi);
	lua_setfield(L, -2, "ffi");
	lua_pop(L, 2);

	lua_pushcfunction(L, type_of);
	lua_setglobal(L, "type");

	if (luaL_loadbuffer(L, compat_source, strlen(compat_source), "=compatibility") || lua_pcall(L, 0, 0, 0)) lua_pop(L, 1);

	lua_getglobal(L, "os");
	lua_pushcfunction(L, os_execute);
	lua_setfield(L, -2, "execute");
	// Emscripten's clock() counts from 1970, which overflows
	static const double start = emscripten_get_now();
	lua_pushcfunction(L, [](lua_State *L) { lua_pushnumber(L, (emscripten_get_now() - start) / 1000); return 1; });
	lua_setfield(L, -2, "clock");
	lua_pop(L, 1);
}
}
