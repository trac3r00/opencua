#!/usr/bin/env bash
# --keychain narrows the identity lookup, but codesign can still consult the
# user's search list. Give only the signing subprocess a private search list.
with_signing_keychain() (
	local dedicated_keychain="$1" signing_home existing
	shift
	signing_home="$(mktemp -d "${TMPDIR:-/tmp}/opencua-sign.XXXXXXXX")"
	trap 'rm -rf "$signing_home"' EXIT
	mkdir -p "$signing_home/Library/Preferences" "$signing_home/Library/Keychains"
	export HOME="$signing_home" CFFIXED_USER_HOME="$signing_home"
	existing="$(security list-keychains -d user)"
	if [[ -n "$existing" ]]; then
		echo "could not isolate the signing keychain; refusing to change the user's search list" >&2
		exit 1
	fi
	security list-keychains -d user -s "$dedicated_keychain"
	"$@"
)
