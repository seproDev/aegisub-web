#!/usr/bin/env python3
"""Replace wasm-function[N] in a browser stack trace (stdin) with function names."""
import pathlib
import re
import sys

symbols = pathlib.Path(__file__).resolve().parent.parent / "build/aegisub/aegisub.js.symbols"
names = dict(line.rstrip("\n").split(":", 1) for line in open(symbols))
sys.stdout.write(re.sub(r"wasm-function\[(\d+)\](:0x[0-9a-f]+)?", lambda m: names.get(m[1], m[0]), sys.stdin.read()))
