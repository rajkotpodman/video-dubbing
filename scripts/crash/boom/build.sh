#!/usr/bin/env bash
# Compile smoke test boom sample library (Linux / macOS, using cc).
# Usage: build.sh <Output directory>
set -euo pipefail

out="$1"
src="$(cd "$(dirname "$0")" && pwd)/boom.c"
mkdir -p "$out"

build() {
  local name="$1"
  shift
  cc -shared -fPIC "$@" -o "$out/$name.node" "$src"
}

build boom-ill -DBOOM_ILL
build boom-segv
build boom-abort -DBOOM_ABORT
build boom-ill-init -DBOOM_ILL -DBOOM_ON_LOAD

ls -la "$out"
