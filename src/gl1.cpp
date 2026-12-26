// Fixed-function OpenGL 1.x subset on WebGL. See gl1.h.
//
// This draws the finished picture and the typesetting tools above it; the subtitles
// are part of the picture. Vertices are transformed on the CPU and drawn as triangles
// by one shader, which gives us wide antialiased lines, which WebGL doesn't have.

#include <GLES2/gl2.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <functional>
#include <map>
#include <set>
#include <vector>

// The real WebGL entry points, taken before gl1.h redirects the names.
namespace real {
constexpr auto Enable = &glEnable;
constexpr auto Disable = &glDisable;
constexpr auto Viewport = &glViewport;
constexpr auto BlendFunc = &glBlendFunc;
constexpr auto ClearColor = &glClearColor;
constexpr auto ClearStencil = &glClearStencil;
constexpr auto Clear = &glClear;
constexpr auto BindTexture = &glBindTexture;
constexpr auto DeleteTextures = &glDeleteTextures;
constexpr auto TexParameteri = &glTexParameteri;
constexpr auto TexImage2D = &glTexImage2D;
constexpr auto TexSubImage2D = &glTexSubImage2D;
constexpr auto DrawArrays = &glDrawArrays;
}

#include "gl1.h"

#include <emscripten/html5_webgl.h>

namespace gl1 {
namespace {
using Mat = std::array<float, 16>; // column major
constexpr Mat identity{1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1};

Mat operator*(Mat const& a, Mat const& b) {
	Mat r;
	for (int c = 0; c < 4; ++c)
		for (int i = 0; i < 4; ++i)
			r[c*4+i] = a[i]*b[c*4] + a[4+i]*b[c*4+1] + a[8+i]*b[c*4+2] + a[12+i]*b[c*4+3];
	return r;
}

struct Vertex {
	float x, y, z, w;
	float r, g, b, a;
	float s, t;
	// Distance from the centre of a line and its half width, both in pixels
	float dist = 0, half = 1e6f;
};

struct Array {
	bool enabled = false;
	int size = 0, stride = 0;
	const char *data = nullptr;
	const float *at(int i) const { return reinterpret_cast<const float *>(data + i * (stride ? stride : size * (int)sizeof(float))); }
};

using List = std::vector<std::function<void()>>;

struct Program {
	GLuint id = 0;
	GLint u_textured = -1, u_swizzle = -1;
};

struct State {
	Program program;

	std::vector<Mat> stacks[2]{{identity}, {identity}};
	int matrix = 0;
	float color[4]{1, 1, 1, 1};
	float tex_coord[2]{0, 0};
	float line_width = 1;
	int viewport[4]{0, 0, 1, 1};
	bool textured = false, smooth_lines = false, invert = false, blend = false;
	GLenum blend_src = GL_ONE, blend_dst = GL_ZERO;
	GLuint bound = 0;
	std::set<GLuint> bgra; // textures uploaded as BGRA, swizzled when sampled
	GLint proxy_format = 0, row_length = 0;

	Array vertex, colors, tex;
	GLenum begin_mode = 0;
	std::vector<Vertex> immediate;

	std::map<GLuint, List> lists;
	GLuint next_list = 1, compiling = 0;
} st;

/// Record the call if a display list is being compiled
template<typename F> bool record(F&& f) {
	if (!st.compiling) return false;
	st.lists[st.compiling].push_back(std::forward<F>(f));
	return true;
}

void add_shader(GLuint program, GLenum type, const char *src) {
	GLuint s = glCreateShader(type);
	glShaderSource(s, 1, &src, nullptr);
	glCompileShader(s);
	glAttachShader(program, s);
	glDeleteShader(s); // together with the program
}

/// Each video display has a context of its own. Nothing else uses it, so everything set
/// here stays as it is.
Program make_program() {
	Program program;
	program.id = glCreateProgram();
	add_shader(program.id, GL_VERTEX_SHADER,
		"attribute vec4 pos; attribute vec4 color; attribute vec2 tex; attribute vec2 line;"
		"varying vec4 v_color; varying vec2 v_tex; varying vec2 v_line;"
		"void main() { gl_Position = pos; v_color = color; v_tex = tex; v_line = line; }");
	add_shader(program.id, GL_FRAGMENT_SHADER,
		"precision highp float;"
		"varying vec4 v_color; varying vec2 v_tex; varying vec2 v_line;"
		"uniform sampler2D image; uniform bool textured; uniform bool swizzle;"
		"void main() {"
		"  vec4 c = v_color;"
		"  if (textured) { vec4 t = texture2D(image, v_tex); c *= swizzle ? vec4(t.bgr, 1.0) : t; }"
		"  c.a *= clamp(v_line.y - abs(v_line.x) + 0.5, 0.0, 1.0);"
		"  gl_FragColor = c;"
		"}");
	const char *names[] = {"pos", "color", "tex", "line"};
	for (int i = 0; i < 4; ++i) glBindAttribLocation(program.id, i, names[i]);
	glLinkProgram(program.id);
	program.u_textured = glGetUniformLocation(program.id, "textured");
	program.u_swizzle = glGetUniformLocation(program.id, "swizzle");
	glUseProgram(program.id);
	GLuint vbo;
	glGenBuffers(1, &vbo);
	glBindBuffer(GL_ARRAY_BUFFER, vbo);
	const int sizes[] = {4, 4, 2, 2};
	size_t offset = 0;
	for (int i = 0; i < 4; ++i) {
		glEnableVertexAttribArray(i);
		glVertexAttribPointer(i, sizes[i], GL_FLOAT, GL_FALSE, sizeof(Vertex), reinterpret_cast<void *>(offset));
		offset += sizes[i] * sizeof(float);
	}
	return program;
}

void draw_triangles(std::vector<Vertex> const& v) {
	if (v.empty()) return;
	glUniform1i(st.program.u_textured, st.textured);
	glUniform1i(st.program.u_swizzle, st.bgra.count(st.bound));
	glBufferData(GL_ARRAY_BUFFER, v.size() * sizeof(Vertex), v.data(), GL_STREAM_DRAW);
	real::DrawArrays(GL_TRIANGLES, 0, v.size());
}

Vertex lerp(Vertex const& a, Vertex const& b, float t) {
	Vertex r = a;
	auto mix = [t](float x, float y) { return x + (y - x) * t; };
	r.x = mix(a.x, b.x); r.y = mix(a.y, b.y); r.z = mix(a.z, b.z); r.w = mix(a.w, b.w);
	r.r = mix(a.r, b.r); r.g = mix(a.g, b.g); r.b = mix(a.b, b.b); r.a = mix(a.a, b.a);
	return r;
}

void add_line(std::vector<Vertex>& out, Vertex a, Vertex b) {
	// The screen-space direction is meaningless behind the eye, so clip there first
	constexpr float eps = 1e-3f;
	if (a.w < eps && b.w < eps) return;
	if (a.w < eps) a = lerp(a, b, (eps - a.w) / (b.w - a.w));
	if (b.w < eps) b = lerp(b, a, (eps - b.w) / (a.w - b.w));

	float vw = st.viewport[2] / 2.f, vh = st.viewport[3] / 2.f;
	float dx = (b.x / b.w - a.x / a.w) * vw, dy = (b.y / b.w - a.y / a.w) * vh;
	float len = std::hypot(dx, dy);
	if (len < 1e-6f) return;
	dx /= len; dy /= len;

	float half = std::max(st.line_width, 1.f) / 2;
	// Antialiased lines need half a pixel of falloff on both sides
	float extent = st.smooth_lines ? half + .5f : half;
	auto corner = [&](Vertex v, float side) {
		v.x += -dy * side * extent / vw * v.w;
		v.y += dx * side * extent / vh * v.w;
		if (st.smooth_lines) { v.dist = side * extent; v.half = half; }
		return v;
	};
	Vertex q[] = {corner(a, -1), corner(a, 1), corner(b, 1), corner(b, -1)};
	for (int i : {0, 1, 2, 0, 2, 3}) out.push_back(q[i]);
}

void draw(GLenum mode, std::vector<Vertex> const& v) {
	std::vector<Vertex> out;
	const size_t n = v.size();
	auto tri = [&](size_t a, size_t b, size_t c) { out.push_back(v[a]); out.push_back(v[b]); out.push_back(v[c]); };
	switch (mode) {
	case GL_TRIANGLES: draw_triangles(v); return;
	case GL_QUADS:
		for (size_t i = 0; i + 3 < n; i += 4) { tri(i, i+1, i+2); tri(i, i+2, i+3); }
		break;
	case GL_QUAD_STRIP:
		for (size_t i = 0; i + 3 < n; i += 2) { tri(i, i+1, i+3); tri(i, i+3, i+2); }
		break;
	case GL_POLYGON: case GL_TRIANGLE_FAN:
		for (size_t i = 1; i + 1 < n; ++i) tri(0, i, i+1);
		break;
	case GL_LINES:
		for (size_t i = 0; i + 1 < n; i += 2) add_line(out, v[i], v[i+1]);
		break;
	case GL_LINE_STRIP: case GL_LINE_LOOP:
		for (size_t i = 0; i + 1 < n; ++i) add_line(out, v[i], v[i+1]);
		if (mode == GL_LINE_LOOP && n > 2) add_line(out, v[n-1], v[0]);
		break;
	}
	draw_triangles(out);
}

Vertex transform(Mat const& m, float x, float y, float z) {
	Vertex v{};
	v.x = m[0]*x + m[4]*y + m[8]*z + m[12];
	v.y = m[1]*x + m[5]*y + m[9]*z + m[13];
	v.z = m[2]*x + m[6]*y + m[10]*z + m[14];
	v.w = m[3]*x + m[7]*y + m[11]*z + m[15];
	v.half = 1e6f;
	return v;
}

Mat mvp() { return st.stacks[1].back() * st.stacks[0].back(); }
void set_color(Vertex& v, const float *c, int n = 4) { v.r = c[0]; v.g = c[1]; v.b = c[2]; v.a = n > 3 ? c[3] : 1.f; }

void apply_blend() {
	// GL_INVERT isn't available; drawing white with these factors gives 1 - dst
	if (st.invert) { real::Enable(GL_BLEND); real::BlendFunc(GL_ONE_MINUS_DST_COLOR, GL_ZERO); return; }
	(st.blend ? real::Enable : real::Disable)(GL_BLEND);
	real::BlendFunc(st.blend_src, st.blend_dst);
}

void set_cap(GLenum cap, bool on) {
	switch (cap) {
	case GL_TEXTURE_2D: st.textured = on; break;
	case GL_LINE_SMOOTH: st.smooth_lines = on; break;
	case GL_COLOR_LOGIC_OP: st.invert = on; apply_blend(); break;
	case GL_BLEND: st.blend = on; apply_blend(); break;
	default: (on ? real::Enable : real::Disable)(cap);
	}
}

Array *client_array(GLenum a) {
	return a == GL_VERTEX_ARRAY ? &st.vertex : a == GL_COLOR_ARRAY ? &st.colors : &st.tex;
}
} // namespace

void Begin(GLenum mode) {
	if (record([=] { Begin(mode); })) return;
	st.begin_mode = mode;
	st.immediate.clear();
}
void End() {
	if (record([] { End(); })) return;
	draw(st.begin_mode, st.immediate);
}
void Vertex2f(float x, float y) {
	if (record([=] { Vertex2f(x, y); })) return;
	Vertex v = transform(mvp(), x, y, 0);
	set_color(v, st.color);
	v.s = st.tex_coord[0]; v.t = st.tex_coord[1];
	st.immediate.push_back(v);
}
void TexCoord2f(float s, float t) {
	if (record([=] { TexCoord2f(s, t); })) return;
	st.tex_coord[0] = s; st.tex_coord[1] = t;
}
void Color4f(float r, float g, float b, float a) {
	if (record([=] { Color4f(r, g, b, a); })) return;
	st.color[0] = r; st.color[1] = g; st.color[2] = b; st.color[3] = a;
}

void MatrixMode(GLenum mode) {
	if (record([=] { MatrixMode(mode); })) return;
	st.matrix = mode == GL_PROJECTION;
}
void LoadIdentity() {
	if (record([] { LoadIdentity(); })) return;
	st.stacks[st.matrix].back() = identity;
}
void PushMatrix() {
	if (record([] { PushMatrix(); })) return;
	auto& s = st.stacks[st.matrix];
	s.push_back(Mat(s.back()));
}
void PopMatrix() {
	if (record([] { PopMatrix(); })) return;
	auto& s = st.stacks[st.matrix];
	if (s.size() > 1) s.pop_back();
}
void MultMatrixf(const float *m) {
	Mat o;
	std::copy_n(m, 16, o.begin());
	if (record([=] { MultMatrixf(o.data()); })) return;
	auto& top = st.stacks[st.matrix].back();
	top = top * o;
}
void Ortho(double l, double r, double b, double t, double n, double f) {
	const float m[16] = {
		float(2 / (r - l)), 0, 0, 0,
		0, float(2 / (t - b)), 0, 0,
		0, 0, float(-2 / (f - n)), 0,
		float(-(r + l) / (r - l)), float(-(t + b) / (t - b)), float(-(f + n) / (f - n)), 1};
	MultMatrixf(m);
}
void Translatef(float x, float y, float z) {
	const float m[16] = {1,0,0,0, 0,1,0,0, 0,0,1,0, x,y,z,1};
	MultMatrixf(m);
}
void Scalef(float x, float y, float z) {
	const float m[16] = {x,0,0,0, 0,y,0,0, 0,0,z,0, 0,0,0,1};
	MultMatrixf(m);
}
void Rotatef(float angle, float x, float y, float z) {
	float len = std::sqrt(x*x + y*y + z*z);
	if (len == 0) return;
	x /= len; y /= len; z /= len;
	float rad = angle * float(M_PI) / 180, c = std::cos(rad), s = std::sin(rad), k = 1 - c;
	const float m[16] = {
		x*x*k + c, y*x*k + z*s, x*z*k - y*s, 0,
		x*y*k - z*s, y*y*k + c, y*z*k + x*s, 0,
		x*z*k + y*s, y*z*k - x*s, z*z*k + c, 0,
		0, 0, 0, 1};
	MultMatrixf(m);
}

// Client arrays are never used inside display lists
void EnableClientState(GLenum array) { client_array(array)->enabled = true; }
void DisableClientState(GLenum array) { client_array(array)->enabled = false; }
static void set_pointer(Array& a, int size, int stride, const void *data) {
	a.size = size; a.stride = stride; a.data = static_cast<const char *>(data);
}
void VertexPointer(int size, GLenum, int stride, const void *data) { set_pointer(st.vertex, size, stride, data); }
void ColorPointer(int size, GLenum, int stride, const void *data) { set_pointer(st.colors, size, stride, data); }
void TexCoordPointer(int size, GLenum, int stride, const void *data) { set_pointer(st.tex, size, stride, data); }

void DrawArrays(GLenum mode, int first, int count) {
	if (!st.vertex.enabled || count <= 0) return;
	const Mat m = mvp();
	std::vector<Vertex> v;
	v.reserve(count);
	for (int i = first; i < first + count; ++i) {
		const float *p = st.vertex.at(i);
		Vertex o = transform(m, p[0], p[1], st.vertex.size > 2 ? p[2] : 0);
		if (st.colors.enabled) set_color(o, st.colors.at(i), st.colors.size);
		else set_color(o, st.color);
		if (st.tex.enabled) { o.s = st.tex.at(i)[0]; o.t = st.tex.at(i)[1]; }
		if (st.invert) o.r = o.g = o.b = o.a = 1;
		v.push_back(o);
	}
	draw(mode, v);
}
void MultiDrawArrays(GLenum mode, const GLint *first, const GLsizei *count, GLsizei n) {
	for (int i = 0; i < n; ++i) DrawArrays(mode, first[i], count[i]);
}

void Enable(GLenum cap) { if (!record([=] { Enable(cap); })) set_cap(cap, true); }
void Disable(GLenum cap) { if (!record([=] { Disable(cap); })) set_cap(cap, false); }
void ShadeModel(GLenum) { } // colours only vary within a primitive when smooth shading is on
void LogicOp(GLenum) { } // only GL_INVERT is ever used
void LineWidth(float width) { if (!record([=] { LineWidth(width); })) st.line_width = width; }
void Viewport(int x, int y, int w, int h) {
	if (record([=] { Viewport(x, y, w, h); })) return;
	int v[] = {x, y, std::max(w, 1), std::max(h, 1)};
	std::copy_n(v, 4, st.viewport);
	real::Viewport(x, y, w, h);
}
void BlendFunc(GLenum src, GLenum dst) {
	if (record([=] { BlendFunc(src, dst); })) return;
	st.blend_src = src; st.blend_dst = dst;
	apply_blend();
}
void ClearColor(float r, float g, float b, float a) { if (!record([=] { ClearColor(r, g, b, a); })) real::ClearColor(r, g, b, a); }
void ClearStencil(int s) { if (!record([=] { ClearStencil(s); })) real::ClearStencil(s); }
void Clear(GLbitfield mask) {
	if (record([=] { Clear(mask); })) return;
	// Every frame starts with this, maybe on another display than before. The handle of a
	// context can be used again, but a program is only known to its own context.
	static std::map<EMSCRIPTEN_WEBGL_CONTEXT_HANDLE, Program> programs;
	auto& program = programs[emscripten_webgl_get_current_context()];
	if (!glIsProgram(program.id)) program = make_program();
	st.program = program;
	real::Clear(mask);
}

void BindTexture(GLenum target, GLuint tex) {
	if (record([=] { BindTexture(target, tex); })) return;
	st.bound = tex;
	real::BindTexture(target, tex);
}
void DeleteTextures(GLsizei n, const GLuint *tex) {
	for (int i = 0; i < n; ++i) st.bgra.erase(tex[i]);
	real::DeleteTextures(n, tex);
}
void TexParameteri(GLenum target, GLenum name, GLint value) {
	real::TexParameteri(target, name, value == GL_CLAMP ? GL_CLAMP_TO_EDGE : value);
}

// WebGL can't convert formats on upload, so a shader swaps the colours of BGRA
void TexImage2D(GLenum target, int level, int, int w, int h, int, GLenum format, GLenum type, const void *data) {
	if (target == GL_PROXY_TEXTURE_2D) {
		GLint max = 0;
		glGetIntegerv(GL_MAX_TEXTURE_SIZE, &max);
		st.proxy_format = w <= max && h <= max ? GL_RGBA8 : 0;
		return;
	}
	if (format == GL_BGRA_EXT) st.bgra.insert(st.bound);
	else st.bgra.erase(st.bound);
	const GLenum stored = format == GL_ALPHA ? GL_LUMINANCE_ALPHA : GL_RGBA; // for text, or pictures
	real::TexImage2D(target, level, stored, w, h, 0, stored, type, data);
}
void PixelStorei(GLenum, GLint value) { st.row_length = value; } // only GL_UNPACK_ROW_LENGTH is ever used
void TexSubImage2D(GLenum target, int level, int x, int y, int w, int h, GLenum format, GLenum type, const void *data) {
	// WebGL 1 can't skip the rest of longer rows. Only pictures have these, with 4 bytes per pixel.
	std::vector<uint32_t> packed;
	if (st.row_length && st.row_length != w) {
		packed.resize(size_t(w) * h);
		for (int row = 0; row < h; ++row)
			std::copy_n(static_cast<const uint32_t *>(data) + size_t(row) * st.row_length, w, packed.data() + size_t(row) * w);
		data = packed.data();
	}
	real::TexSubImage2D(target, level, x, y, w, h, format == GL_BGRA_EXT ? GL_RGBA : format, type, data);
}
void GetTexLevelParameteriv(GLenum, int, GLenum, GLint *out) { *out = st.proxy_format; }

GLuint GenLists(int n) { GLuint r = st.next_list; st.next_list += n; return r; }
void NewList(GLuint list, GLenum) { st.lists[list].clear(); st.compiling = list; }
void EndList() { st.compiling = 0; }
void CallList(GLuint list) { for (auto& f : st.lists[list]) f(); }
void DeleteLists(GLuint list, int n) { for (int i = 0; i < n; ++i) st.lists.erase(list + i); }
}
