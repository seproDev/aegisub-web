#pragma once

#include <lua.hpp>

namespace agi::lua {
/// Adds what scripts expect from LuaJIT
void open_luajit_compat(lua_State *L);
/// Pushes the replacement for pangocairo
void push_pango(lua_State *L);
}
