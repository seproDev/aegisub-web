// The native libraries automation scripts can use through FFI. A web page can't load
// any, so they are part of the program, and this replaces dlopen() and dlsym() for
// them: listed functions are found, whatever path a script tries to load from.
//
// Included are the libraries scripts come with, those they expect on every system,
// and replacements for what doesn't work in a browser. The latter are only as
// complete as DependencyControl needs. Every Lua state runs in this one process, so
// locks between "processes" are really between the threads scripts run on.

#include <algorithm>
#include <cstdarg>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>

#include <emscripten.h>
#include <fcntl.h>
#include <fontconfig/fontconfig.h>
#include <gif_lib.h>
#include <lodepng.h>
#include <turbojpeg.h>
#include <ft2build.h>
#include FT_FREETYPE_H
#include FT_OUTLINE_H
#include FT_TRUETYPE_TABLES_H
#include FT_TYPE1_TABLES_H
extern "C" {
#include <SubInspector.h>
}
#include <semaphore.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

EM_JS_DEPS(native_libs, "$stringToNewUTF8,$UTF8ToString");

// Returns the HTTP status, or 0 if there was no response. Scripts run on worker
// threads, where a synchronous request is allowed; on the main thread the bytes
// have to travel through a string.
EM_JS(int, http_get, (const char *url, int timeout, uint8_t **data, size_t *size), {
	try {
		const xhr = new XMLHttpRequest();
		const worker = typeof window === 'undefined';
		xhr.open('GET', UTF8ToString(url), false);
		if (worker) {
			xhr.responseType = 'arraybuffer';
			xhr.timeout = timeout;
		}
		else xhr.overrideMimeType('text/plain; charset=x-user-defined');
		xhr.send();
		const bytes = worker ? new Uint8Array(xhr.response || 0) : Uint8Array.from(xhr.responseText, (c) => c.charCodeAt(0) & 0xff);
		const copy = _malloc(bytes.length || 1);
		HEAPU8.set(bytes, copy);
		HEAPU32[data >> 2] = copy;
		HEAPU32[size >> 2] = bytes.length;
		return xhr.status;
	} catch (e) {
		return 0;
	}
})

EM_JS(char *, page_download_proxy, (), { return stringToNewUTF8(Module.downloadProxy || ""); })

EM_JS(char *, encode_url, (const char *url), { return stringToNewUTF8(encodeURIComponent(UTF8ToString(url))); })

namespace {
/// Servers have to allow requests from other sites. For those which don't, the
/// page can name a proxy, which gets the encoded address appended.
std::string download_proxy;
__attribute__((constructor)) void read_page_settings() {
	char *proxy = page_download_proxy();
	download_proxy = proxy;
	free(proxy);
}

// ---- time ----

// Scripts declare both fields as long, but time_t has 64 bits here
int web_clock_gettime(int clock, long *result) {
	timespec ts{};
	int ret = clock_gettime(clock == 1 ? CLOCK_MONOTONIC : CLOCK_REALTIME, &ts);
	result[0] = ts.tv_sec;
	result[1] = ts.tv_nsec;
	return ret;
}

int web_poll(void *, unsigned long, int timeout) { // only used without files, to sleep
	if (timeout > 0) usleep(timeout * 1000);
	return 0;
}

// ---- files ----

std::mutex file_locks_mutex;
std::map<ino_t, int> file_locks; ///< inode -> descriptor holding the lock

void release_file_lock(int fd) {
	std::lock_guard<std::mutex> lock(file_locks_mutex);
	std::erase_if(file_locks, [=](auto const& held) { return held.second == fd; });
}

int web_close(int fd) {
	release_file_lock(fd);
	return close(fd);
}

int web_flock(int fd, int operation) {
	if (operation & 8) { // LOCK_UN
		release_file_lock(fd);
		return 0;
	}
	// Without blocking, whether asked to or not. Shared locks are treated as exclusive.
	struct stat st;
	std::lock_guard<std::mutex> lock(file_locks_mutex);
	if (fstat(fd, &st)) return -1;
	auto [it, added] = file_locks.try_emplace(st.st_ino, fd);
	return added || it->second == fd ? 0 : -1;
}

int web_getaddrinfo(const char *, const char *, const void *, void *) { return -2; } // web pages can't look up names
void web_freeaddrinfo(void *) { }

// ---- named semaphores ----

std::mutex semaphores_mutex;
std::map<std::string, sem_t *> semaphores;

sem_t *web_sem_open(const char *name, int, ...) {
	std::lock_guard<std::mutex> lock(semaphores_mutex);
	auto& sem = semaphores[name];
	// Never freed, as another state may still hold it after it was unlinked
	if (!sem) sem_init(sem = new sem_t, 0, 1); // all start with 1
	return sem;
}
int web_sem_close(sem_t *) { return 0; }
int web_sem_unlink(const char *name) {
	std::lock_guard<std::mutex> lock(semaphores_mutex);
	return semaphores.erase(name) ? 0 : -1;
}

// ---- curl ----
// Transfers run one after the other, one in each call to curl_multi_perform. The
// caller polls that in a loop, reporting progress and checking for cancellation.

struct Transfer {
	std::string url;
	FILE *file = nullptr;
	double timeout = 0;  ///< seconds
	double max_size = 0; ///< bytes
	bool fail_on_error = false;
	double received = 0;
	int status = 0;
};

enum { CURLE_OK = 0, CURLE_COULDNT_CONNECT = 7, CURLE_HTTP_RETURNED_ERROR = 22, CURLE_WRITE_ERROR = 23, CURLE_FILESIZE_EXCEEDED = 63 };

int run(Transfer& t) {
	uint8_t *data = nullptr;
	size_t size = 0;
	int timeout = t.timeout > 0 ? t.timeout * 1000 : 60000;
	t.status = http_get(t.url.c_str(), timeout, &data, &size);
	if (!t.status && !download_proxy.empty()) {
		char *encoded = encode_url(t.url.c_str());
		t.status = http_get((download_proxy + encoded).c_str(), timeout, &data, &size);
		free(encoded);
	}
	std::unique_ptr<uint8_t, decltype(&free)> owner(data, free);
	if (!t.status) return CURLE_COULDNT_CONNECT;
	if (t.fail_on_error && t.status >= 400) return CURLE_HTTP_RETURNED_ERROR;
	if (t.max_size > 0 && size > t.max_size) return CURLE_FILESIZE_EXCEEDED;
	if (t.file && fwrite(data, 1, size, t.file) != size) return CURLE_WRITE_ERROR;
	t.received = size;
	return CURLE_OK;
}

struct Message { // CURLMsg
	int msg;
	void *easy_handle;
	union { void *whatever; int result; } data;
};

struct Multi {
	std::deque<Transfer *> waiting;
	std::deque<Message> finished;
	Message last; ///< returned from curl_multi_info_read
};

int curl_easy_setopt(Transfer *t, int option, ...) {
	va_list args;
	va_start(args, option);
	switch (option) {
		case 10002: t->url = va_arg(args, const char *); break;
		case 10001: t->file = va_arg(args, FILE *); break;
		case 13: t->timeout = va_arg(args, long); break;
		case 114: t->max_size = va_arg(args, long); break;
		case 45: t->fail_on_error = va_arg(args, long); break;
		// The browser decides about everything else: redirects, protocols, connections
	}
	va_end(args);
	return CURLE_OK;
}

int curl_easy_getinfo(Transfer *t, int info, ...) {
	va_list args;
	va_start(args, info);
	switch (info) {
		case 0x300008: *va_arg(args, double *) = t->received; break;
		case 0x30000F: *va_arg(args, double *) = t->received > 0 ? t->received : -1; break;
		case 0x200002: *va_arg(args, long *) = t->status; break;
	}
	va_end(args);
	return CURLE_OK;
}

const char *curl_easy_strerror(int error) {
	switch (error) {
		case CURLE_COULDNT_CONNECT: return "No answer, or the server doesn't allow access from web pages";
		case CURLE_HTTP_RETURNED_ERROR: return "The server returned an error";
		case CURLE_WRITE_ERROR: return "Writing the file failed";
		case CURLE_FILESIZE_EXCEEDED: return "The file is larger than allowed";
	}
	return "Transfer failed";
}

Transfer *curl_easy_init() { return new Transfer; }
void curl_easy_cleanup(Transfer *t) { delete t; }
Multi *curl_multi_init() { return new Multi; }
void curl_multi_cleanup(Multi *m) { delete m; }
int curl_multi_setopt(Multi *, int, long) { return 0; }

int curl_multi_add_handle(Multi *m, Transfer *t) {
	m->waiting.push_back(t);
	return 0;
}
int curl_multi_remove_handle(Multi *m, Transfer *t) {
	std::erase(m->waiting, t);
	std::erase_if(m->finished, [=](Message const& f) { return f.easy_handle == t; });
	return 0;
}
int curl_multi_perform(Multi *m, int *running) {
	if (!m->waiting.empty()) {
		auto t = m->waiting.front();
		m->waiting.pop_front();
		Message done{1, t, {}}; // CURLMSG_DONE
		done.data.result = run(*t);
		m->finished.push_back(done);
	}
	*running = m->waiting.size();
	return 0;
}
Message *curl_multi_info_read(Multi *m, int *left) {
	if (m->finished.empty()) return nullptr;
	m->last = m->finished.front();
	m->finished.pop_front();
	*left = m->finished.size();
	return &m->last;
}
int curl_multi_wait(Multi *, void *, unsigned, int, int *numfds) { // nothing is ever in progress between calls
	if (numfds) *numfds = 1;
	return 0;
}

// ---- fonts ----

/// Scripts look for the fonts of a style by name, so list those which stand in for
/// a missing one (see fonts.conf) under that name as well
FcFontSet *web_FcFontList(FcConfig *config, FcPattern *pattern, FcObjectSet *objects) {
	auto fonts = FcFontList(config, pattern, objects);
	if (!fonts) return nullptr;
	auto family = [](FcPattern *font) -> std::string {
		FcChar8 *name;
		return FcPatternGetString(font, FC_FAMILY, 0, &name) == FcResultMatch ? reinterpret_cast<char *>(name) : "";
	};
	for (auto [ours, theirs] : {std::pair{"Liberation Sans", "Arial"}, {"Liberation Serif", "Times New Roman"}, {"Liberation Mono", "Courier New"}}) {
		const int count = fonts->nfont;
		if (std::any_of(fonts->fonts, fonts->fonts + count, [&](FcPattern *font) { return family(font) == theirs; })) continue;
		for (int i = 0; i < count; ++i) {
			if (family(fonts->fonts[i]) != ours) continue;
			auto copy = FcPatternDuplicate(fonts->fonts[i]);
			for (auto object : {FC_FAMILY, FC_FULLNAME}) {
				FcChar8 *old;
				if (FcPatternGetString(copy, object, 0, &old) != FcResultMatch) continue;
				std::string name = theirs + std::string(reinterpret_cast<char *>(old)).substr(strlen(ours));
				FcPatternDel(copy, object);
				FcPatternAddString(copy, object, reinterpret_cast<const FcChar8 *>(name.c_str()));
			}
			FcFontSetAdd(fonts, copy);
		}
	}
	return fonts;
}
}

// ---- Clipper2 ----
// From clipper.wrap.cpp, which has no header

extern "C" {
struct PathD;
struct PathsD;
const char *version();
const char *errVal();
void setPrecision(int);
PathD *NewPath();
void PathFree(PathD *);
bool PathAddPoint(PathD *, double, double);
int PathLen(PathD *);
void *PathGet(PathD *, int);
void PathSet(PathD *, int, double, double);
PathD *PathMove(PathD *, double, double);
bool PathFlattenLine(PathD *, int, double, double, double, double);
bool PathFlattenBezier(PathD *, int, double, double, double, double, double, double, double, double);
PathD *PathFlatten(PathD *, int);
PathsD *NewPaths();
void PathsFree(PathsD *);
bool PathsAdd(PathsD *, PathD *);
int PathsLen(PathsD *);
PathD *PathsGet(PathsD *, int);
void PathsSet(PathsD *, int, PathD *);
PathsD *PathsMove(PathsD *, double, double);
PathsD *PathsFlatten(PathsD *, int);
PathsD *PathsInflate(PathsD *, double, int, int, double, double);
PathsD *PathsIntersect(PathsD *, PathsD *, int);
PathsD *PathsUnion(PathsD *, PathsD *, int);
PathsD *PathsDifference(PathsD *, PathsD *, int);
PathsD *PathsXor(PathsD *, PathsD *, int);
}

// ---- Clipper ----
// The predecessor, from another clipper.wrap.cpp

extern "C" {
struct Path;
struct Paths;
struct ClipperOffset;
struct Clipper;
const char *error_val();
Path *path_new();
void path_free(Path *);
void *path_get(Path *, int);
bool path_add(Path *, long long, long long);
int path_size(Path *);
bool path_orientation(Path *);
double path_area(Path *);
void path_reverse(Path *);
int path_point_in_polygon(Path *, long long, long long);
Paths *path_simplify(Path *, int);
Path *path_clean_polygon(Path *, double);
Paths *paths_new();
void paths_free(Paths *);
Path *paths_get(Paths *, int);
bool paths_add(Paths *, Path *);
int paths_size(Paths *);
void paths_reverse(Paths *);
Paths *paths_simplify(Paths *, int);
Paths *paths_clean_polygon(Paths *, double);
ClipperOffset *offset_new(double, double);
void offset_free(ClipperOffset *);
Paths *offset_path(ClipperOffset *, Path *, double, int, int);
Paths *offset_paths(ClipperOffset *, Paths *, double, int, int);
void offset_clear(ClipperOffset *);
Clipper *clipper_new(int);
void clipper_free(Clipper *);
void clipper_clear(Clipper *);
void clipper_reverse_solution(Clipper *, bool);
void clipper_preserve_collinear(Clipper *, bool);
void clipper_strictly_simple(Clipper *, bool);
bool clipper_add_path(Clipper *, Path *, int, bool);
bool clipper_add_paths(Clipper *, Paths *, int, bool);
Paths *clipper_execute(Clipper *, int, int, int);
}

// ---- the list ----

namespace {
struct Symbol { const char *name; void *address; };
struct Library { std::string_view name; std::initializer_list<Symbol> symbols; };

#define F(name) {#name, (void *)(name)}
#define WEB(name) {#name, reinterpret_cast<void *>(web_##name)}

const Library libraries[] = {
	{"c", {
		F(malloc), F(calloc), F(realloc), F(free), F(memcpy), F(memmove), F(memset), F(memcmp), F(strlen), F(strcmp), F(strncmp),
		F(strdup), F(strerror), F(getenv), F(fopen), F(fclose), F(fread), F(fwrite), F(fseek), F(ftell), F(fflush), F(remove), F(rename),
		F(open), F(read), F(write), F(unlink), F(mkdir), F(rmdir), F(access), F(getpid), F(usleep),
		WEB(clock_gettime), WEB(poll), WEB(close), WEB(flock), WEB(getaddrinfo), WEB(freeaddrinfo),
		WEB(sem_open), F(sem_wait), F(sem_trywait), F(sem_post), WEB(sem_close), WEB(sem_unlink),
	}},
	{"curl", {
		F(curl_easy_init), F(curl_easy_setopt), F(curl_easy_getinfo), F(curl_easy_strerror), F(curl_easy_cleanup),
		F(curl_multi_init), F(curl_multi_setopt), F(curl_multi_add_handle), F(curl_multi_remove_handle), F(curl_multi_perform),
		F(curl_multi_info_read), F(curl_multi_wait), F(curl_multi_cleanup),
	}},
	{"freetype", {
		F(FT_Init_FreeType), F(FT_Done_FreeType), F(FT_New_Face), F(FT_New_Memory_Face), F(FT_Done_Face), F(FT_Request_Size),
		F(FT_Set_Char_Size), F(FT_Set_Pixel_Sizes), F(FT_Load_Glyph), F(FT_Load_Char), F(FT_Get_Char_Index), F(FT_Get_First_Char),
		F(FT_Get_Next_Char), F(FT_Get_Kerning), F(FT_Select_Charmap), F(FT_Set_Charmap), F(FT_MulFix), F(FT_MulDiv), F(FT_DivFix),
		F(FT_Outline_Decompose), F(FT_Outline_Transform), F(FT_Outline_Translate), F(FT_Outline_Embolden), F(FT_Outline_Get_Orientation),
		F(FT_Outline_Get_CBox), F(FT_Get_Sfnt_Table), F(FT_Get_PS_Font_Info),
	}},
	{"fontconfig", {
		F(FcInitLoadConfigAndFonts), F(FcConfigDestroy), F(FcConfigSubstitute), F(FcDefaultSubstitute), F(FcFontMatch), F(FcFontSort),
		WEB(FcFontList), F(FcFontSetDestroy), F(FcNameParse), F(FcPatternCreate), F(FcPatternDestroy), F(FcPatternAddString),
		F(FcPatternAddInteger), F(FcPatternAddBool), F(FcPatternGetString), F(FcPatternGetInteger), F(FcPatternGetBool),
		F(FcObjectSetCreate), F(FcObjectSetBuild), F(FcObjectSetAdd), F(FcObjectSetDestroy),
	}},
	{"SubInspector", {
		F(si_getVersion), F(si_getErrorString), F(si_init), F(si_changeResolution), F(si_reloadFonts), F(si_setHeader),
		F(si_setScript), F(si_calculateBounds), F(si_cleanup),
	}},
	{"clipper2", {
		F(version), F(errVal), F(setPrecision), F(NewPath), F(PathFree), F(PathAddPoint), F(PathLen), F(PathGet), F(PathSet),
		F(PathMove), F(PathFlattenLine), F(PathFlattenBezier), F(PathFlatten), F(NewPaths), F(PathsFree), F(PathsAdd), F(PathsLen),
		F(PathsGet), F(PathsSet), F(PathsMove), F(PathsFlatten), F(PathsInflate), F(PathsIntersect), F(PathsUnion),
		F(PathsDifference), F(PathsXor),
	}},
	{"polyclipping", {
		F(error_val), F(path_new), F(path_free), F(path_get), F(path_add), F(path_size), F(path_orientation), F(path_area),
		F(path_reverse), F(path_point_in_polygon), F(path_simplify), F(path_clean_polygon), F(paths_new), F(paths_free),
		F(paths_get), F(paths_add), F(paths_size), F(paths_reverse), F(paths_simplify), F(paths_clean_polygon), F(offset_new),
		F(offset_free), F(offset_path), F(offset_paths), F(offset_clear), F(clipper_new), F(clipper_free), F(clipper_clear),
		F(clipper_reverse_solution), F(clipper_preserve_collinear), F(clipper_strictly_simple), F(clipper_add_path),
		F(clipper_add_paths), F(clipper_execute),
	}},
	{"lodepng", {
		{"LODEPNG_VERSION_STRING", &LODEPNG_VERSION_STRING},
		F(lodepng_error_text), F(lodepng_decode32_file), F(lodepng_encode32_file),
	}},
	{"giflib", {
		F(DGifOpenFileName), F(DGifOpen), F(DGifSlurp), F(DGifCloseFile), F(GifErrorString), F(DGifSavedExtensionToGCB),
	}},
	{"turbojpeg", {
		F(tjInitDecompress), F(tjDecompressHeader3), F(tjDecompress2), F(tjDestroy), F(tjGetErrorStr),
	}},
};

thread_local std::string load_error;
}

extern "C" {
// Without a name, this is about the program itself
void *web_dlopen(const char *path, int) {
	std::string_view name = path ? path : "c";
	if (auto slash = name.rfind('/'); slash != name.npos) name.remove_prefix(slash + 1);
	if (name.starts_with("lib")) name.remove_prefix(3);
	name = name.substr(0, name.find(".so"));
	for (auto const& library : libraries)
		if (library.name == name) return const_cast<Library *>(&library);
	load_error = std::string(path) + ": this library is not part of the web version of Aegisub";
	return nullptr;
}

void *web_dlsym(void *library, const char *name) {
	for (auto const& symbol : (library ? static_cast<Library *>(library) : libraries)->symbols)
		if (!strcmp(symbol.name, name)) return symbol.address;
	load_error = std::string(name) + " is not available in the web version of Aegisub";
	return nullptr;
}

int web_dlclose(void *) { return 0; }
char *web_dlerror() { return load_error.empty() ? nullptr : load_error.data(); }
}
