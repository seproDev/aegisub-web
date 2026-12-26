// The parts of text_input.js which talk to the text editors

#include <emscripten.h>
#include <wx/app.h>
#include <wx/eventfilter.h>
#include <wx/stc/stc.h>
#include <wx/utils.h>

#include <string>

namespace {
/// Moving and deleting by words and lines as everywhere else on a Mac, with Option and
/// Command (which wx calls Alt and Ctrl)
void AssignMacKeys(wxStyledTextCtrl *editor) {
	struct { int key, modifiers, command, extend; } const keys[] = {
		{wxSTC_KEY_LEFT, wxSTC_KEYMOD_ALT, wxSTC_CMD_WORDLEFT, wxSTC_CMD_WORDLEFTEXTEND},
		{wxSTC_KEY_RIGHT, wxSTC_KEYMOD_ALT, wxSTC_CMD_WORDRIGHTEND, wxSTC_CMD_WORDRIGHTENDEXTEND},
		{wxSTC_KEY_LEFT, wxSTC_KEYMOD_CTRL, wxSTC_CMD_VCHOME, wxSTC_CMD_VCHOMEEXTEND},
		{wxSTC_KEY_RIGHT, wxSTC_KEYMOD_CTRL, wxSTC_CMD_LINEEND, wxSTC_CMD_LINEENDEXTEND},
		{wxSTC_KEY_UP, wxSTC_KEYMOD_CTRL, wxSTC_CMD_DOCUMENTSTART, wxSTC_CMD_DOCUMENTSTARTEXTEND},
		{wxSTC_KEY_DOWN, wxSTC_KEYMOD_CTRL, wxSTC_CMD_DOCUMENTEND, wxSTC_CMD_DOCUMENTENDEXTEND},
		{wxSTC_KEY_BACK, wxSTC_KEYMOD_ALT, wxSTC_CMD_DELWORDLEFT, 0},
		{wxSTC_KEY_DELETE, wxSTC_KEYMOD_ALT, wxSTC_CMD_DELWORDRIGHTEND, 0},
	};
	for (auto const& [key, modifiers, command, extend] : keys) {
		editor->CmdKeyAssign(key, modifiers, command);
		if (extend) editor->CmdKeyAssign(key, modifiers | wxSTC_KEYMOD_SHIFT, extend);
	}
}

struct FocusWatcher final : wxEventFilter {
	FocusWatcher() { wxEvtHandler::AddFilter(this); }

	int FilterEvent(wxEvent& event) override {
		const auto type = event.GetEventType();
		if (type != wxEVT_SET_FOCUS && type != wxEVT_KILL_FOCUS) return Event_Skip;
		auto editor = dynamic_cast<wxStyledTextCtrl *>(event.GetEventObject());
		if (!editor) return Event_Skip;
		if (type == wxEVT_SET_FOCUS && (wxGetOsVersion() & wxOS_MAC)) AssignMacKeys(editor);
		if (type == wxEVT_SET_FOCUS && !editor->GetReadOnly()) EM_ASM({ Module.textInput.start(); });
		else EM_ASM({ Module.textInput.stop(); });
		return Event_Skip;
	}
} watcher;

wxStyledTextCtrl *focused_editor() {
	return wxTheApp ? dynamic_cast<wxStyledTextCtrl *>(wxWindow::FindFocus()) : nullptr;
}
}

extern "C" {
/// Position of the caret on the page, and its height
EMSCRIPTEN_KEEPALIVE const char *aegisub_caret() {
	static std::string result;
	result = "0 0 20";
	if (auto editor = focused_editor()) {
		const wxPoint pos = editor->ClientToScreen(editor->PointFromPosition(editor->GetCurrentPos()));
		result = std::to_string(pos.x) + " " + std::to_string(pos.y) + " " + std::to_string(editor->TextHeight(0));
	}
	return result.c_str();
}
}
