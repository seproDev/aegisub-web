#pragma once

#include <libaegisub/signal.h>

#include <set>
#include <string>
#include <string_view>

/// Asks for the installed fonts a subtitle file in ASS format uses. They arrive
/// later, see FontsChanged().
void RequestFontsOf(std::string_view script);

/// Waits until an installed font can be used, if there is one with this name.
/// Does nothing on the main thread, which can't wait.
/// @return Whether a font was added
bool WaitForFont(std::string const& name);

/// Whether there is already a font with this name
bool HasFont(std::string const& name);

/// The fonts there are already
std::set<std::string> FontFamilies();

/// Called on the main thread when there are more fonts than before
agi::signal::Signal<>& FontsChanged();

/// Increases when there are more fonts than before
int FontsVersion();
