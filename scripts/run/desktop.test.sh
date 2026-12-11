#!/usr/bin/env bash

set -euo pipefail

repo_source="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

# shellcheck source=scripts/run/desktop.sh
source "$repo_source/scripts/run/desktop.sh"

[[ "$(DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/session-bus linux_session_bus_socket)" == "/tmp/session-bus" ]]
[[ "$(DBUS_SESSION_BUS_ADDRESS= XDG_RUNTIME_DIR=/run/user/123 linux_session_bus_socket)" == "/run/user/123/bus" ]]

events=()
desktop_doctor() { events+=(desktop-doctor); }
build_web() { events+=(build-web); }
cargo() { events+=("cargo:$*"); }
desktop_check >/dev/null
[[ "${events[*]}" == "desktop-doctor build-web cargo:check --locked -p secure-comms-backend --all-targets" ]]

test_tmp_root="$(cd "${TMPDIR:-/tmp}" && pwd -P)"
desktop_test_root="$(mktemp -d "$test_tmp_root/comms-desktop-browser-test.XXXXXXXX")"
cleanup() {
  [[ "$desktop_test_root" == "$test_tmp_root"/comms-desktop-browser-test.* ]] || return 1
  rm -rf -- "$desktop_test_root"
}
trap cleanup EXIT

CARGO_TARGET_DIR=/tmp/comms-desktop-browser-target
tauri_app_dir="$repo_source/apps/client"
[[ "$(desktop_backend_profile)" == debug ]]
[[ "$(COMMS_APP_NATIVE_PROFILE=release desktop_backend_profile)" == release ]]
if COMMS_APP_NATIVE_PROFILE=unexpected desktop_backend_profile >/dev/null 2>&1; then
  echo "Invalid desktop backend profile was accepted." >&2
  exit 1
fi
case "$(uname -s)" in
  MINGW* | MSYS*) expected_suffix=.exe ;;
  *) expected_suffix="" ;;
esac
[[ "$(desktop_backend_binary debug)" == "$CARGO_TARGET_DIR/debug/secure-comms-backend$expected_suffix" ]]

events=()
build_desktop_backend debug
[[ "${events[*]}" == "build-web cargo:build --locked -p secure-comms-backend --features desktop-release" ]]
events=()
build_desktop_backend release
[[ "${events[*]}" == "build-web cargo:build --locked -p secure-comms-backend --features desktop-release --release" ]]

if launch_desktop_browser_instances 3 >/dev/null 2>&1; then
  echo "Invalid desktop instance count was accepted." >&2
  exit 1
fi

comms_state_root="$desktop_test_root/state"
record_backend_args() { printf '%s\n' "$@"; }
default_args="$(COMMS_APP_STATE_ROOT= run_desktop_backend record_backend_args desktop-default)"
[[ "$default_args" != *--state-dir* && ! -e "$comms_state_root" ]]
restore_args="$(COMMS_APP_STATE_ROOT= run_desktop_backend record_backend_args desktop-default --restore-session)"
[[ "$restore_args" == *--restore-session* && "$restore_args" != *--state-dir* ]]
legacy_args="$(COMMS_APP_STATE_ROOT="$comms_state_root" run_desktop_backend record_backend_args desktop-default)"
[[ "$legacy_args" == *--state-dir* && -d "$comms_state_root/desktop-default" ]]
expected_data="$comms_state_root/desktop-peer-a"
[[ "$(prepare_desktop_profile_dir desktop-peer-a)" == "$expected_data" ]]
[[ -d "$expected_data" ]]
mkdir -p -- "$desktop_test_root/redirect-target"
ln -s -- "$desktop_test_root/redirect-target" "$comms_state_root/desktop-peer-b"
if prepare_desktop_profile_dir desktop-peer-b >/dev/null 2>&1; then
  echo "Linked desktop peer profile was accepted." >&2
  exit 1
fi

echo "Desktop requirements, build, and launch tests passed."
