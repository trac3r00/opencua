#!/usr/bin/env bash
# Builds the native helpers of @opencua/core as universal binaries (arm64 + x86_64), so one checkout
# runs on Apple Silicon and Intel Macs alike:
#
#   libsckit.dylib   ScreenCaptureKit capture shim.
#   cursor-overlay   the agent cursor overlay.
#   permission-drag  the panel `opencua permissions grant` attaches to System Settings, to drag the helper app
#                    into a Privacy & Security list.
#   virtual-space    the agents' own display and the picture-in-picture that shows it to the person.
#
# Both target macOS 15.0, the oldest macOS opencua supports. Calling an API newer than that without an
# @available check is a build error, which keeps the target true. The script ends by recording the hashes of
# its inputs in build-inputs.sha256; scripts/setup.sh and `opencua doctor` compare them to tell whether the
# committed binaries still match their sources.
#
# Requires the Xcode Command Line Tools (clang, lipo) with a macOS SDK that ships ScreenCaptureKit.

set -euo pipefail

native_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
architectures=(-arch arm64 -arch x86_64)
deployment_target=(-mmacosx-version-min=15.0)
availability_errors=(-Werror=unguarded-availability -Werror=unguarded-availability-new)

# cursor-overlay.m and buddy-hud.m share opencua-control.h; buddy-hud.m also includes buddy-lasso.h, buddy-pill-view.h, buddy-draw.h, buddy-settings-window.h, buddy-callout-view.h, buddy-cursor-view.h.
sources=(sckit.m cursor-overlay.m opencua-surface.m buddy-hud.m voice-input.m permission-drag.m virtual-space.m password-fill.m opencua-control.h buddy-lasso.h buddy-pill-view.h buddy-draw.h buddy-settings-window.h buddy-callout-view.h buddy-cursor-view.h buddy-bubble-view.h buddy-history.h buddy-strings.h buddy-stream.h buddy-secrets.h buddy-memory.h buddy-watch.h buddy-info.plist voice-input-info.plist
	buddy-build.sh buddy-writing.h buddy-writing-store.h buddy-writing-field.h buddy-writing-controller.h buddy-writing-model.swift workspace-generation.m)
for source in "${sources[@]}"; do
	if [[ ! -f "${native_dir}/${source}" ]]; then
		echo "error: missing ${native_dir}/${source}" >&2
		exit 1
	fi
done

clang \
	"${architectures[@]}" \
	-dynamiclib \
	-install_name @rpath/libsckit.dylib \
	-O2 \
	-fobjc-arc \
	"${deployment_target[@]}" \
	"${availability_errors[@]}" \
	-framework ScreenCaptureKit \
	-framework CoreGraphics \
	-framework CoreAudio \
	-framework CoreMedia \
	-framework CoreVideo \
	-framework Foundation \
	-framework ImageIO \
	-framework CoreServices \
	-framework AppKit \
	"${native_dir}/workspace-generation.m" \
	"${native_dir}/sckit.m" \
	-o "${native_dir}/libsckit.dylib"
echo "built ${native_dir}/libsckit.dylib ($(lipo -archs "${native_dir}/libsckit.dylib"))"

clang \
	"${architectures[@]}" \
	-O2 \
	-fobjc-arc \
	"${deployment_target[@]}" \
	"${availability_errors[@]}" \
	-framework Cocoa \
	-framework Foundation \
	"${native_dir}/cursor-overlay.m" \
	-o "${native_dir}/cursor-overlay"
echo "built ${native_dir}/cursor-overlay ($(lipo -archs "${native_dir}/cursor-overlay"))"

clang \
	"${architectures[@]}" \
	-O2 \
	-fobjc-arc \
	"${deployment_target[@]}" \
	"${availability_errors[@]}" \
	-framework AppKit \
	-framework Foundation \
	-framework WebKit \
	-framework CoreGraphics \
	"${native_dir}/opencua-surface.m" \
	-o "${native_dir}/opencua-surface"
echo "built ${native_dir}/opencua-surface ($(lipo -archs "${native_dir}/opencua-surface"))"

# The status pill at the bottom of the screen that shows what agents driving OpenCUA are doing.
bash "$native_dir/buddy-build.sh" "$native_dir/buddy-hud"
echo "built ${native_dir}/buddy-hud ($(lipo -archs "${native_dir}/buddy-hud"))"

clang \
	"${architectures[@]}" \
	-O2 \
	-fobjc-arc \
	"${deployment_target[@]}" \
	"${availability_errors[@]}" \
	-Wl,-sectcreate,__TEXT,__info_plist,"${native_dir}/voice-input-info.plist" \
	-framework Foundation \
	-framework AVFoundation \
	-framework Speech \
	"${native_dir}/voice-input.m" \
	-o "${native_dir}/voice-input"
echo "built ${native_dir}/voice-input ($(lipo -archs "${native_dir}/voice-input"))"

clang \
	"${architectures[@]}" \
	-O2 \
	-fobjc-arc \
	"${deployment_target[@]}" \
	"${availability_errors[@]}" \
	-framework AppKit \
	-framework Foundation \
	-framework CoreGraphics \
	"${native_dir}/permission-drag.m" \
	-o "${native_dir}/permission-drag"
echo "built ${native_dir}/permission-drag ($(lipo -archs "${native_dir}/permission-drag"))"

clang \
	"${architectures[@]}" \
	-O2 \
	-fobjc-arc \
	"${deployment_target[@]}" \
	"${availability_errors[@]}" \
	-framework AppKit \
	-framework ApplicationServices \
	-framework CoreGraphics \
	-framework LocalAuthentication \
	-framework Security \
	"${native_dir}/password-fill.m" \
	-o "${native_dir}/password-fill"
echo "built ${native_dir}/password-fill ($(lipo -archs "${native_dir}/password-fill"))"

# The agents' own display (a private CGVirtualDisplay) and the picture-in-picture that shows it to the person.
clang \
	"${architectures[@]}" \
	-O2 \
	-fobjc-arc \
	"${deployment_target[@]}" \
	"${availability_errors[@]}" \
	-framework Cocoa \
	-framework CoreGraphics \
	-framework CoreImage \
	-framework CoreMedia \
	-framework CoreVideo \
	-framework ScreenCaptureKit \
	"${native_dir}/virtual-space.m" \
	-o "${native_dir}/virtual-space"
echo "built ${native_dir}/virtual-space ($(lipo -archs "${native_dir}/virtual-space"))"

(cd "${native_dir}" && shasum -a 256 build.sh "${sources[@]}" >build-inputs.sha256)
echo "recorded input hashes in ${native_dir}/build-inputs.sha256"

# Sign the helpers with the stable identity (see scripts/sign-native.sh): ad-hoc builds change
# the cdhash every rebuild, which resets macOS TCC consents and re-prompts every app.
bash "$native_dir/../../../scripts/sign-native.sh" \
	"$native_dir/libsckit.dylib" \
	"$native_dir/cursor-overlay" \
	"$native_dir/opencua-surface" \
	"$native_dir/buddy-hud" \
	"$native_dir/voice-input" \
	"$native_dir/permission-drag" \
	"$native_dir/virtual-space" \
	"$native_dir/password-fill"
