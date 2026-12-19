#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/buddy-writing.XXXXXXXX")"
trap 'rm -rf "$scratch"' EXIT
clang -fobjc-arc -mmacosx-version-min=15.0 -Werror=unguarded-availability-new \
  -framework Cocoa -framework ApplicationServices buddy-writing.m -o "$scratch/test"
OPENCUA_STATE_DIR="$scratch" "$scratch/test"
clang -fobjc-arc -mmacosx-version-min=15.0 -Werror=unguarded-availability-new \
  -framework Cocoa -framework ApplicationServices -framework AVFoundation buddy-writing-turns.m -o "$scratch/turns"
OPENCUA_STATE_DIR="$scratch/turns-state" "$scratch/turns"
