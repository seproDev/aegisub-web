// The subset of fixed-function OpenGL 1.x that Aegisub uses, on top of WebGL.
// Include this instead of <GL/gl.h>; the macros at the end redirect the calls.
#pragma once

#include <GLES2/gl2.h>

#ifndef APIENTRY
#define APIENTRY
#endif

typedef double GLdouble;

#define GL_QUADS 0x0007
#define GL_QUAD_STRIP 0x0008
#define GL_POLYGON 0x0009
#define GL_FLAT 0x1D00
#define GL_SMOOTH 0x1D01
#define GL_MODELVIEW 0x1700
#define GL_PROJECTION 0x1701
#define GL_COMPILE 0x1300
#define GL_VERTEX_ARRAY 0x8074
#define GL_COLOR_ARRAY 0x8076
#define GL_TEXTURE_COORD_ARRAY 0x8078
#define GL_LINE_SMOOTH 0x0B20
#define GL_COLOR_LOGIC_OP 0x0BF2
#define GL_CLAMP 0x2900
#define GL_RGBA8 0x8058
#define GL_BGRA_EXT 0x80E1
#define GL_PROXY_TEXTURE_2D 0x8064
#define GL_TEXTURE_INTERNAL_FORMAT 0x1003
#define GL_UNPACK_ROW_LENGTH 0x0CF2

namespace gl1 {
void Begin(GLenum mode);
void End();
void Vertex2f(float x, float y);
void TexCoord2f(float s, float t);
void Color4f(float r, float g, float b, float a);
void MatrixMode(GLenum mode);
void LoadIdentity();
void PushMatrix();
void PopMatrix();
void MultMatrixf(const float *m);
void Ortho(double l, double r, double b, double t, double n, double f);
void Translatef(float x, float y, float z);
void Scalef(float x, float y, float z);
void Rotatef(float angle, float x, float y, float z);
void EnableClientState(GLenum array);
void DisableClientState(GLenum array);
void VertexPointer(int size, GLenum type, int stride, const void *data);
void ColorPointer(int size, GLenum type, int stride, const void *data);
void TexCoordPointer(int size, GLenum type, int stride, const void *data);
void DrawArrays(GLenum mode, int first, int count);
void MultiDrawArrays(GLenum mode, const GLint *first, const GLsizei *count, GLsizei n);
void Enable(GLenum cap);
void Disable(GLenum cap);
void ShadeModel(GLenum mode);
void LogicOp(GLenum op);
void LineWidth(float width);
void Viewport(int x, int y, int w, int h);
void BlendFunc(GLenum src, GLenum dst);
void ClearColor(float r, float g, float b, float a);
void ClearStencil(int s);
void Clear(GLbitfield mask);
void BindTexture(GLenum target, GLuint tex);
void DeleteTextures(GLsizei n, const GLuint *tex);
void TexParameteri(GLenum target, GLenum name, GLint value);
void PixelStorei(GLenum name, GLint value);
void TexImage2D(GLenum target, int level, int internal, int w, int h, int border, GLenum format, GLenum type, const void *data);
void TexSubImage2D(GLenum target, int level, int x, int y, int w, int h, GLenum format, GLenum type, const void *data);
void GetTexLevelParameteriv(GLenum target, int level, GLenum name, GLint *out);
GLuint GenLists(int n);
void NewList(GLuint list, GLenum mode);
void EndList();
void CallList(GLuint list);
void DeleteLists(GLuint list, int n);
}

#define glBegin gl1::Begin
#define glEnd gl1::End
#define glVertex2f gl1::Vertex2f
#define glTexCoord2f gl1::TexCoord2f
#define glColor4f gl1::Color4f
#define glMatrixMode gl1::MatrixMode
#define glLoadIdentity gl1::LoadIdentity
#define glPushMatrix gl1::PushMatrix
#define glPopMatrix gl1::PopMatrix
#define glMultMatrixf gl1::MultMatrixf
#define glOrtho gl1::Ortho
#define glTranslatef gl1::Translatef
#define glScalef gl1::Scalef
#define glRotatef gl1::Rotatef
#define glEnableClientState gl1::EnableClientState
#define glDisableClientState gl1::DisableClientState
#define glVertexPointer gl1::VertexPointer
#define glColorPointer gl1::ColorPointer
#define glTexCoordPointer gl1::TexCoordPointer
#define glDrawArrays gl1::DrawArrays
#define glMultiDrawArrays gl1::MultiDrawArrays
#define glEnable gl1::Enable
#define glDisable gl1::Disable
#define glShadeModel gl1::ShadeModel
#define glLogicOp gl1::LogicOp
#define glLineWidth gl1::LineWidth
#define glViewport gl1::Viewport
#define glBlendFunc gl1::BlendFunc
#define glClearColor gl1::ClearColor
#define glClearStencil gl1::ClearStencil
#define glClear gl1::Clear
#define glBindTexture gl1::BindTexture
#define glDeleteTextures gl1::DeleteTextures
#define glTexParameteri gl1::TexParameteri
#define glPixelStorei gl1::PixelStorei
#define glTexImage2D gl1::TexImage2D
#define glTexSubImage2D gl1::TexSubImage2D
#define glGetTexLevelParameteriv gl1::GetTexLevelParameteriv
#define glGenLists gl1::GenLists
#define glNewList gl1::NewList
#define glEndList gl1::EndList
#define glCallList gl1::CallList
#define glDeleteLists gl1::DeleteLists
