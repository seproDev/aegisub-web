#!/bin/bash
# Build everything from scratch into dist/. JOBS sets the number of parallel compilers (default 12).
set -euo pipefail
cd "$(dirname "$0")"
./fetch.sh
./build-deps.sh
./build-wx.sh
./build-app.sh
./package.sh
