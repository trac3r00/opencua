#!/usr/bin/env bash
# Builds the signed TCC helper app for the opencua MCP server.
#
#   scripts/build-tcc-helper.sh [<output dir>]    build <output dir>/opencua-mcp.app (default: packages/mcp/dist)
#   scripts/build-tcc-helper.sh --inputs-digest   print the digest of the inputs a build would use, and exit
#
# macOS charges Accessibility, Screen Recording and Automation to a process's responsible process,
# which for a server started by an MCP client is the client. This bundle gives the server its own
# identity: a small launcher is the bundle's executable, it re-spawns itself with responsibility
# disclaimed and that copy runs the bundled Node, so the server's asks name this app
# ("opencua-mcp", dev.opencua.mcp by default) instead of the host or a bare "node". The build
# registers the app with LaunchServices, without which System Settings does not list it and
# tccutil cannot find it. OPENCUA_BUNDLE_ID sets another bundle id; without it a rebuild keeps
# the id of the helper it replaces.
#
# Note for rebuilds: with ad-hoc signing (the default) the code identity changes on every build,
# so macOS treats a rebuilt bundle as a new app and asks for Screen Recording and Accessibility
# again. Set OPENCUA_SIGN_IDENTITY to a stable certificate to keep one identity across builds.
# Every build records the digest of its inputs (the launcher source and flags, Info.plist and the
# bundle id, but not the version or the bundled Node) in Contents/Resources/helper-inputs.sha256,
# so setup and the doctor ask for a rebuild only when one of those changed.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
print_digest=0
out_dir="$repo/packages/mcp/dist"
case "${1:-}" in
	--inputs-digest) print_digest=1 ;;
	"") ;;
	*) out_dir="$1" ;;
esac
app="$out_dir/opencua-mcp.app"
executable="opencua-mcp"
server="$repo/packages/mcp/dist/server.js"
launcher_source="$repo/scripts/tcc-helper-launcher.m"
icon_source="$repo/packages/mcp/assets/appicon.png"
node_bin="${OPENCUA_NODE:-}"
# Default to the stable identity when the dedicated keychain exists: ad-hoc rebuilds reset
# TCC grants (Screen Recording/Accessibility/AppleEvents) and re-prompt every app.
# Keychains created before the OpenCUA rename keep their original file name, password and identity name.
signing_keychain="$repo/.signing/opencua-signing.keychain-db"
stable_identity="opencua dev"
keychain_password="opencua-local-signing"
if [[ ! -f "$signing_keychain" && -f "$repo/.signing/apple-cua-signing.keychain-db" ]]; then
	signing_keychain="$repo/.signing/apple-cua-signing.keychain-db"
	stable_identity="apple-cua dev"
	keychain_password="apple-cua-local-signing"
fi
if [[ -z "${OPENCUA_SIGN_IDENTITY:-}" && -f "$signing_keychain" ]]; then
	# No -v: the self-signed certificate is not trusted (trusting it needs a password dialog) and signs all the same.
	if security find-identity -p codesigning "$signing_keychain" 2>/dev/null | grep -q "\"$stable_identity\""; then
		OPENCUA_SIGN_IDENTITY="$stable_identity"
	fi
fi
sign_identity="${OPENCUA_SIGN_IDENTITY:--}"
if [[ "$sign_identity" == "$stable_identity" && -f "$signing_keychain" ]]; then
	if ! security unlock-keychain -p "$keychain_password" "$signing_keychain"; then
		echo "$signing_keychain does not unlock, so the helper cannot be signed as \"$stable_identity\" and the working helper was left as it is. Repair the keychain, keeping the same identity and its permission grants: $repo/scripts/create-signing-identity.sh --repair" >&2
		exit 1
	fi
else
	signing_keychain=""
fi
minimum_macos="15.0"
stamp="Contents/Resources/helper-inputs.sha256"
lsregister="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"

bundle_id="dev.opencua.mcp"
if [[ -n "${OPENCUA_BUNDLE_ID:-}" ]]; then
	bundle_id="$OPENCUA_BUNDLE_ID"
# macOS 15 plutil can write errors to stdout. Older builds may even have saved one as the ID.
elif [[ -f "$app/Contents/Info.plist" ]] &&
	previous_id="$(/usr/bin/plutil -extract CFBundleIdentifier raw -o - "$app/Contents/Info.plist" 2>/dev/null)" &&
	[[ "$previous_id" =~ ^[A-Za-z0-9.-]+$ && "$previous_id" != "dev.applecua.mcp" ]]; then
	bundle_id="$previous_id"
fi
# This Mac's CPU, also from a shell that runs under Rosetta, where uname -m says x86_64.
if [[ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" == 1 ]]; then
	host_arch=arm64
	node_arch=arm64
else
	host_arch=x86_64
	node_arch=x64
fi
launcher_flags=(-O2 -Wall -arch "$host_arch" "-mmacosx-version-min=$minimum_macos")
# The launcher is also the MCP server's stdio supervisor (JSON framing, FSEvents for rebuilds).
launcher_link=(-fobjc-arc -framework Foundation -framework CoreServices)

# Info.plist of a helper with version $1.
info_plist() {
	cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleDevelopmentRegion</key>
	<string>en</string>
	<key>CFBundleDisplayName</key>
	<string>opencua-mcp</string>
	<key>CFBundleExecutable</key>
	<string>$executable</string>
	<key>CFBundleIdentifier</key>
	<string>$bundle_id</string>
	<key>CFBundleIconFile</key>
	<string>appicon</string>
	<key>CFBundleInfoDictionaryVersion</key>
	<string>6.0</string>
	<key>CFBundleName</key>
	<string>opencua-mcp</string>
	<key>CFBundlePackageType</key>
	<string>APPL</string>
	<key>LSUIElement</key>
	<true/>
	<key>CFBundleShortVersionString</key>
	<string>$1</string>
	<key>CFBundleVersion</key>
	<string>$1</string>
	<key>LSMinimumSystemVersion</key>
	<string>$minimum_macos</string>
	<key>NSAppleEventsUsageDescription</key>
	<string>opencua drives the apps you approve.</string>
	<key>NSMicrophoneUsageDescription</key>
	<string>opencua Buddy uses your microphone so you can talk to it.</string>
</dict>
</plist>
PLIST
}

# What makes up the helper's code identity, without the version: each rebuild costs the person both permission
# grants, so a release that changes none of these keeps the helper.
inputs_digest() {
	{
		printf 'launcher %s\n' "$(shasum -a 256 <"$launcher_source" | awk '{ print $1 }')"
		printf 'launcher-flags %s\n' "${launcher_flags[*]}"
		printf 'launcher-link %s\n' "${launcher_link[*]}"
		info_plist "(any version)"
	} | shasum -a 256 | awk '{ print $1 }'
}

if ((print_digest)); then
	inputs_digest
	exit 0
fi

# Only a self-contained Node can live inside the bundle: Homebrew's build links libnode.dylib and
# Cellar paths (/opt/homebrew on Apple Silicon, /usr/local on Intel) that do not exist there, so
# copying it produces a bundle whose launcher dies with "Library not loaded" at runtime. It must
# also be built for this Mac's CPU, or the helper runs under Rosetta (or, without Rosetta, not at
# all). Prefer OPENCUA_NODE, then the first such node on PATH and in the usual local installs,
# and refuse loudly instead of shipping a broken bundle.
# Bun reports Node's process.versions and process.arch, so it passes the checks below and then cannot
# run the helper; only a real Node has neither the Bun nor the Deno global.
node_is_real_node() {
	[[ "$("$1" -p 'typeof Bun === "undefined" && typeof Deno === "undefined"' 2>/dev/null)" == "true" ]]
}

bundled_node_is_self_contained() {
	local dependencies
	dependencies="$(otool -L "$1" 2>/dev/null || true)"
	[[ -n "$dependencies" ]] || return 1
	! grep -Eq 'libnode|/opt/homebrew|/usr/local/(opt|Cellar)' <<<"$dependencies"
}

arch_of_node() {
	"$1" -p process.arch 2>/dev/null || echo "an unknown CPU"
}

resolve_node_bin() {
	if [[ -n "$node_bin" ]]; then
		node_is_real_node "$node_bin" ||
			{ echo "OPENCUA_NODE=$node_bin is Bun or Deno pretending to be node; the bundled helper needs a real node from https://nodejs.org" >&2; return 1; }
		printf '%s\n' "$node_bin"
		return 0
	fi
	local candidate
	while IFS= read -r candidate; do
		[[ -n "$candidate" && -x "$candidate" ]] || continue
		if node_is_real_node "$candidate" && bundled_node_is_self_contained "$candidate" &&
			[[ "$(arch_of_node "$candidate")" == "$node_arch" ]]; then
			printf '%s\n' "$candidate"
			return 0
		fi
	done < <(
		which -a node 2>/dev/null || true
		printf '%s\n' "$HOME/.local/bin/node" /usr/local/bin/node "${OPENCUA_HOME:-$HOME/.opencua}/node/bin/node"
	)
	return 1
}

node_bin="$(resolve_node_bin || true)"
if [[ -z "$node_bin" ]]; then
	echo "no self-contained $node_arch node found; set OPENCUA_NODE to a standalone node binary (Homebrew's node links libnode.dylib and cannot be bundled), or run ./scripts/setup.sh, which downloads one" >&2
	exit 1
fi
if [[ "$(arch_of_node "$node_bin")" != "$node_arch" ]]; then
	echo "$node_bin is built for $(arch_of_node "$node_bin") and this Mac needs $node_arch; set OPENCUA_NODE to a $node_arch node from https://nodejs.org" >&2
	exit 1
fi
if [[ ! -f "$server" ]]; then
	echo "missing $server; run: pnpm --filter @opencua/mcp build" >&2
	exit 1
fi
if [[ ! -f "$launcher_source" ]]; then
	echo "missing $launcher_source" >&2
	exit 1
fi
if [[ ! -f "$icon_source" ]]; then
	echo "missing $icon_source" >&2
	exit 1
fi

version="$("$node_bin" -p 'require(process.argv[1]).version' "$repo/packages/mcp/package.json")"

# Built beside the current helper and moved into place only once signed and verified: a failed build leaves the
# working helper (and the permissions macOS granted it) untouched, and a running helper keeps its own files.
build="$out_dir/.opencua-mcp.app.build-$$"
trap 'rm -rf "$build"' EXIT
rm -rf "$build"
mkdir -p "$build/Contents/MacOS" "$build/Contents/Resources"

cp -c "$node_bin" "$build/Contents/Resources/node" 2>/dev/null || cp "$node_bin" "$build/Contents/Resources/node"
chmod 755 "$build/Contents/Resources/node"

cc "${launcher_flags[@]}" "${launcher_link[@]}" -o "$build/Contents/MacOS/$executable" "$launcher_source"

# The icon ships as a multi-resolution .icns so Finder, System Settings and the privacy panes
# render the helper as an app instead of a generic process.
iconset="$out_dir/appicon.iconset"
rm -rf "$iconset"
mkdir -p "$iconset"
for size in 16 32 128 256 512; do
	sips -z "$size" "$size" "$icon_source" --out "$iconset/icon_${size}x${size}.png" >/dev/null
	sips -z "$((size * 2))" "$((size * 2))" "$icon_source" --out "$iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$iconset" -o "$build/Contents/Resources/appicon.icns"
rm -rf "$iconset"

info_plist "$version" >"$build/Contents/Info.plist"
if ! plutil -lint "$build/Contents/Info.plist" >/dev/null; then
	echo "Info.plist failed plutil -lint" >&2
	exit 1
fi
inputs_digest >"$build/$stamp"

# The bundled Node carries the bundle's identifier and is signed before the bundle, so a grant
# recorded for the bundle id covers the process that asks and the bundle seal covers it (and the stamp).
sign_helper() {
	codesign --force "$@" --identifier "$bundle_id" "$build/Contents/Resources/node"
	# Hardened runtime stays off: the executable is Node and needs its JIT pages.
	codesign --force "$@" "$build"
}
if [[ -n "$signing_keychain" ]]; then
	# shellcheck source=scripts/signing-keychain.sh
	source "$repo/scripts/signing-keychain.sh"
	with_signing_keychain "$signing_keychain" sign_helper --sign "$sign_identity" --keychain "$signing_keychain"
else
	sign_helper --sign "$sign_identity"
fi
codesign --verify --deep --strict "$build"
# A valid signature alone does not imply continuity: even a keychain with the same name
# can contain a different certificate. Check the staged app before moving either bundle.
matches_installed_signature() {
	local requirement
	requirement="$(/usr/bin/codesign -d -r- "$1" 2>&1 | sed -n 's/^.*designated => //p')" || return 1
	[[ -n "$requirement" ]] && /usr/bin/codesign --verify -R="$requirement" "$2"
}
if [[ -d "$app" && "${OPENCUA_ALLOW_IDENTITY_CHANGE:-0}" != 1 ]]; then
	old_id="$(/usr/bin/plutil -extract CFBundleIdentifier raw -o - "$app/Contents/Info.plist" 2>/dev/null || true)"
	if [[ "$old_id" != "$bundle_id" ]] || ! matches_installed_signature "$app" "$build"; then
		echo "kept $app: the replacement could not prove it preserves macOS permissions. Restore the original signing identity or run ./scripts/setup.sh --rebuild-helper to accept new permission prompts." >&2
		exit 1
	fi
fi
retired="$out_dir/.opencua-mcp.app.old-$$"
if [[ -d "$app" ]]; then mv "$app" "$retired"; fi
if ! mv "$build" "$app"; then
	if [[ -d "$retired" ]]; then mv "$retired" "$app"; fi
	echo "could not move the new helper into $app; the previous helper is back in place" >&2
	exit 1
fi
rm -rf "$retired"
"$lsregister" -f "$app" ||
	echo "warning: LaunchServices did not register $app, so System Settings may not list it" >&2

echo "built $app ($bundle_id) with node $("$node_bin" --version) for $host_arch from $node_bin"
if [[ "$sign_identity" == "-" ]]; then
	echo "note: ad-hoc signed, so this build is a new code identity; macOS will ask for Screen Recording and Accessibility again (set OPENCUA_SIGN_IDENTITY for one stable identity across builds)"
fi
codesign -dv "$app" 2>&1 | sed -n '1,6p'
