// The parts of Aegisub which the web page talks to, and web versions of a few
// platform functions.

#include "include/aegisub/context.h"
#include "auto4_base.h"
#include "compat.h"
#include "frame_main.h"
#include "main.h"
#include "options.h"
#include "project.h"
#include "subs_controller.h"
#include "utils.h"
#include "video_controller.h"
#include "web/wait.h"

#include <libaegisub/dispatch.h>
#include <libaegisub/option.h>
#include <libaegisub/option_value.h>

#include <emscripten.h>
#include <emscripten/console.h>
#include <unicode/udata.h>
#include <wx/wasm/private/dispatch.h>
#include <wx/wasm/private/modal.h>
#include <wx/wasm/private/yieldwait.h>

#include <algorithm>
#include <cerrno>
#include <initializer_list>
#include <string>
#include <vector>
#include <sys/stat.h>
#include <sys/time.h>

EM_JS(int, browser_cores, (), { return navigator.hardwareConcurrency || 4; })

extern "C" {
// Missing from Emscripten's libc. Aegisub only sets the current time, and Boost
// refers to System V shared memory without it ever being used.
int futimes(int fd, const struct timeval tv[2]) {
	if (!tv) return futimens(fd, nullptr);
	const struct timespec ts[2] = {{tv[0].tv_sec, tv[0].tv_usec * 1000}, {tv[1].tv_sec, tv[1].tv_usec * 1000}};
	return futimens(fd, ts);
}
int shmdt(const void *) { errno = EINVAL; return -1; }

/// Overrides Emscripten's version, which every library sizes its thread pool by.
/// The browser has to start all threads in advance, so keep their number bounded.
int emscripten_num_logical_cores() {
	return std::clamp(browser_cores(), 2, 8);
}

/// The page loads ICU's data right into memory. As a file, ICU would copy all of it.
EMSCRIPTEN_KEEPALIVE void aegisub_use_icu_data(const void *data) {
	UErrorCode err = U_ZERO_ERROR;
	udata_setCommonData(data, &err);
	if (U_FAILURE(err)) emscripten_err("ICU's data could not be loaded");
}

/// Whether a dialog is open which has to be closed first, or a script is running
EMSCRIPTEN_KEEPALIVE int aegisub_is_busy() {
	// The last window is in front, and keeps the others from being used
	return !wxTheApp || wxGetApp().Frames().empty() || wxWasmIsBlockedByModal(wxGetApp().Frames().back());
}

/// Open files which were dropped on the page; paths are separated by |
EMSCRIPTEN_KEEPALIVE void aegisub_open_files(const char *paths) {
	if (!wxTheApp) return;
	wxArrayString files = wxSplit(wxString::FromUTF8(paths), '|', '\0');
	wxTheApp->CallAfter([files] {
		if (aegisub_is_busy()) {
			EM_ASM({ Module.notify('Close the dialog before opening files'); });
			return;
		}
		std::vector<agi::fs::path> list;
		for (auto const& file : files) list.push_back(from_wx(file));
		wxGetApp().Frames().back()->Context().project->LoadList(list);
	});
}

/// Whether leaving the page would lose changes
EMSCRIPTEN_KEEPALIVE int aegisub_is_modified() {
	if (!wxTheApp) return 0;
	for (auto frame : wxGetApp().Frames())
		if (frame->Context().subsController->IsModified()) return 1;
	return 0;
}

/// Automation scripts were installed
EMSCRIPTEN_KEEPALIVE void aegisub_reload_scripts() {
	if (!wxTheApp) return;
	wxTheApp->CallAfter([] {
		if (config::global_scripts) config::global_scripts->Reload();
	});
}

/// Aegisub writes its settings when it exits, which a browser tab never does
EMSCRIPTEN_KEEPALIVE void aegisub_flush_settings() {
	if (!wxTheApp || !config::opt) return;
	try { config::opt->Flush(); }
	catch (agi::Exception const& e) { emscripten_err(e.GetMessage().c_str()); }
}
}

// The same as for a modal dialog
static void wait_for(int token) {
	wxWasmBlockInput(true);
	const int depth = wxWasmDispatchDepth;
	wxWasmDispatchDepth = 0;
	wxWasmYieldUntil(token);
	wxWasmDispatchRestore(depth, "WaitInBackground");
	wxWasmBlockInput(false);
}

void WaitInBackground(std::function<void()> work) {
	const int token = wxWasmBeginWait("background");
	if (token <= 0) return work();

	agi::dispatch::Background().Async([=] {
		work();
		MAIN_THREAD_ASYNC_EM_ASM({ globalThis.__wxScheduler.resolveWait($0, 0); }, token);
	});
	wait_for(token);
}

void PrepareThreads(int count) {
	if (EM_ASM_INT({ return Module.threads.ready($0); }, count)) return;
	const int token = wxWasmBeginWait("threads");
	if (token <= 0) return;
	EM_ASM({
		Module.threads.prepare($0).finally(() => globalThis.__wxScheduler.resolveWait($1, 0));
	}, count, token);
	wait_for(token);
}

void RestartAegisub() {
	config::opt->Flush();
	EM_ASM({ setTimeout(() => Module.restart()); });
}
