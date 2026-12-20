#!/usr/bin/env bash
# Creates the dedicated signing keychain + self-signed code-signing identity for opencua.
#
#   scripts/create-signing-identity.sh              create a new identity in <repo>/.signing. A new certificate is a
#                                                   new code identity: macOS asks for every permission again.
#   scripts/create-signing-identity.sh --repair     rebuild <repo>/.signing's keychain from the certificate and key kept
#                                                   beside it, for a keychain that no longer unlocks. The certificate
#                                                   stays the same, so the helper's identity and its permission grants do.
#   scripts/create-signing-identity.sh --if-missing what setup runs: keep an identity that exists (repairing its keychain
#                                                   when needed), create one only when there is none.
#
# macOS binds a permission grant to the helper's designated requirement. Signed with this certificate that requirement
# is `identifier "dev.opencua.mcp" and certificate root = H"<this certificate>"`, which every rebuild keeps, so grants
# survive updates. Ad hoc signing binds them to one build's hash instead, and every rebuild loses them.
#
# Nothing here asks the person for anything: the certificate is not added to the trust settings (that shows a password
# dialog), and codesign and the designated requirement do not need it to be trusted.
#
# Run once per machine. The private key never leaves <repo>/.signing, which git ignores. OPENCUA_SIGNING_DIR sets
# another folder (tests use it).
set -euo pipefail

signing="${OPENCUA_SIGNING_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.signing}"
mode="${1:-create}"
case "$mode" in
	create | --repair | --if-missing) ;;
	*)
		echo "usage: $0 [--repair | --if-missing]" >&2
		exit 2
		;;
esac

# Identities created before the OpenCUA rename keep their original file names, password and name.
existing=""
for name in opencua apple-cua; do
	if [[ -f "$signing/$name-signing.key" ]]; then
		existing="$name"
		break
	fi
done

# Lists untrusted identities too (no -v): a self-signed certificate is not trusted, and signs all the same.
holds_identity() {
	security find-identity -p codesigning "$1" 2>/dev/null | grep -q "\"$2 dev\""
}

# Builds <name>'s keychain from the key and certificate beside it; nothing to do when it unlocks and holds the identity.
repair() {
	local name="$1"
	local key="$signing/$name-signing.key" crt="$signing/$name-signing.crt"
	local keychain="$signing/$name-signing.keychain-db" password="$name-local-signing"
	for file in "$key" "$crt"; do
		if [[ ! -f "$file" ]]; then
			echo "repair: missing $file; without the old key and certificate the identity cannot be kept" >&2
			echo "        create a new one with: $0 (macOS then asks for every permission again)" >&2
			return 1
		fi
	done
	if security unlock-keychain -p "$password" "$keychain" 2>/dev/null && holds_identity "$keychain" "$name"; then
		[[ "$mode" == "--if-missing" ]] || echo "repair: $keychain unlocks and holds \"$name dev\"; nothing to repair"
		return 0
	fi
	if [[ -f "$keychain" ]]; then
		local backup
		backup="$keychain.bak-$(date +%Y%m%d%H%M%S)"
		mv "$keychain" "$backup"
		echo "repair: moved the keychain that does not unlock to $backup"
	fi
	security create-keychain -p "$password" "$keychain"
	security set-keychain-settings "$keychain"
	security unlock-keychain -p "$password" "$keychain"
	security import "$key" -k "$keychain" -T /usr/bin/codesign -P "" >/dev/null
	security import "$crt" -k "$keychain" -T /usr/bin/codesign >/dev/null
	security set-key-partition-list -S apple-tool:,apple: -s -k "$password" "$keychain" >/dev/null
	if ! holds_identity "$keychain" "$name"; then
		echo "repair: $keychain still has no \"$name dev\" identity; check that $key and $crt belong together" >&2
		return 1
	fi
	echo "\"$name dev\" is ready in $keychain ($(openssl x509 -in "$crt" -noout -fingerprint -sha1))"
}

if [[ "$mode" == "--repair" ]]; then
	repair "${existing:-opencua}"
	exit
fi

if [[ -n "$existing" ]]; then
	if [[ "$mode" == "--if-missing" ]]; then
		# Also finishes an identity whose creation stopped before its keychain was made.
		repair "$existing"
		exit
	fi
	echo "$signing/$existing-signing.key already exists; a new identity would replace it and macOS would ask for every permission again." >&2
	echo "To fix a keychain that does not unlock, keep it: $0 --repair" >&2
	exit 1
fi

mkdir -p "$signing"
(
	umask 077
	openssl req -x509 -newkey rsa:3072 -nodes -days 3650 \
		-subj "/CN=opencua dev/O=opencua local" \
		-addext "keyUsage=digitalSignature" \
		-addext "extendedKeyUsage=codeSigning" \
		-keyout "$signing/opencua-signing.key" -out "$signing/opencua-signing.crt" 2>/dev/null
)
repair opencua
echo "sign-native.sh and build-tcc-helper.sh sign with it from now on, so rebuilt helpers keep their permission grants"
