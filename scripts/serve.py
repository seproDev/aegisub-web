#!/usr/bin/env python3
"""Serve dist/ locally with the headers SharedArrayBuffer needs. Usage: serve.py [port]"""
import functools
import http.server
import pathlib
import sys


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, ".wasm": "application/wasm"}

    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_request(self, *args):
        pass


port = int(sys.argv[1]) if len(sys.argv) > 1 else 8421
root = pathlib.Path(__file__).resolve().parent.parent / "dist"
print(f"http://localhost:{port}/")
http.server.ThreadingHTTPServer(("127.0.0.1", port), functools.partial(Handler, directory=root)).serve_forever()
