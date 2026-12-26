#!/bin/bash
# Rebuild and repackage after a change. With "wx" as argument, wxWidgets too.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p build
run() { if ! "$1" > "$2" 2>&1; then grep -E "error|undefined symbol" "$2" | head -30; tail -3 "$2"; exit 1; fi; }
if [ "${1:-}" = wx ]; then run ./scripts/build-wx.sh build/wx.log; rm -f build/aegisub/aegisub.js; fi
run ./scripts/build-app.sh build/app.log
run ./scripts/package.sh build/package.log
