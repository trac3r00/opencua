#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/../../.." && pwd)
cli="$root/packages/cli/dist/cli.js"
feature=${1:-}
evidence_root=${OPENCUA_VERIFY_EVIDENCE:-/tmp/opencua-verify/evidence}

if [[ ! -f "$cli" ]]; then
	echo "packages/cli/dist/cli.js is missing; build the CLI first" >&2
	exit 1
fi

run_cli() {
	local name=$1
	shift
	local dir="$evidence_root/$feature"
	mkdir -p "$dir"
	set +e
	node "$cli" "$@" >"$dir/$name.stdout" 2>"$dir/$name.stderr"
	local code=$?
	set -e
	printf '%s\n' "$code" >"$dir/$name.exit"
	if [[ -n ${OPENCUA_STATE_DIR:-} ]]; then
		printf 'OPENCUA_STATE_DIR=%q node packages/cli/dist/cli.js %s\n' "$OPENCUA_STATE_DIR" "$*" >"$dir/$name.command"
	else
		printf 'node packages/cli/dist/cli.js %s\n' "$*" >"$dir/$name.command"
	fi
	return 0
}

case "$feature" in
version)
	run_cli version --version
	run_cli help --help
	test "$(cat "$evidence_root/version/version.exit")" = 0
	grep -qx '0.7.1' "$evidence_root/version/version.stdout"
	test "$(cat "$evidence_root/version/help.exit")" = 0
	grep -q 'Usage: opencua' "$evidence_root/version/help.stdout"
	;;
doctor)
	run_cli doctor doctor
	test "$(cat "$evidence_root/doctor/doctor.exit")" = 1
	grep -q 'opencua needs macOS 15.0' "$evidence_root/doctor/doctor.stdout"
	;;
stop-switch)
	state=$(mktemp -d /tmp/opencua-verify-state.XXXXXX)
	trap 'rm -rf "$state"' EXIT
	export OPENCUA_STATE_DIR="$state"
	run_cli before stop-status
	run_cli stop stop --reason verify
	run_cli stopped stop-status
	run_cli resume resume
	run_cli after stop-status
	test "$(cat "$evidence_root/stop-switch/before.exit")" = 0
	grep -qx 'computer use is not stopped' "$evidence_root/stop-switch/before.stdout"
	test "$(cat "$evidence_root/stop-switch/stop.exit")" = 0
	grep -q 'computer use stopped' "$evidence_root/stop-switch/stop.stdout"
	test "$(cat "$evidence_root/stop-switch/stopped.exit")" = 0
	grep -q 'stopped (cli' "$evidence_root/stop-switch/stopped.stdout"
	test "$(cat "$evidence_root/stop-switch/resume.exit")" = 0
	grep -qx 'computer use resumed' "$evidence_root/stop-switch/resume.stdout"
	test "$(cat "$evidence_root/stop-switch/after.exit")" = 0
	grep -qx 'computer use is not stopped' "$evidence_root/stop-switch/after.stdout"
	;;
*)
	echo "usage: drive.sh version|doctor|stop-switch" >&2
	exit 1
	;;
esac
