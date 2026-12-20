#!/usr/bin/env bash
# Keep the on-device model in the HUD. No helper process, request file or IPC.
set -euo pipefail
native="$(cd "$(dirname "$0")" && pwd)"
out="${1:?output path required}"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/buddy-build.XXXXXXXX")"
trap 'rm -rf "$tmp"' EXIT
for arch in arm64 x86_64; do
	target="$arch-apple-macosx15.0"
	mkdir "$tmp/$arch"
	clang -target "$target" -O2 -fobjc-arc -Werror=unguarded-availability \
		-Werror=unguarded-availability-new -c "$native/buddy-hud.m" -o "$tmp/hud.o"
	swiftc -target "$target" -parse-as-library -O "$native/buddy-writing-model.swift" \
		"$tmp/hud.o" -framework Cocoa -framework AVFoundation -framework ApplicationServices \
		-Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$native/buddy-info.plist" \
		-o "$tmp/$arch/buddy-hud"
done
lipo -create "$tmp/arm64/buddy-hud" "$tmp/x86_64/buddy-hud" -output "$out"
