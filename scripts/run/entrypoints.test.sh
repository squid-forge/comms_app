#!/usr/bin/env bash

set -euo pipefail

repo_source="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
entrypoint_test_root="$(mktemp -d -t comms-entrypoints-test.XXXXXXXX)"

cleanup() {
  [[ "$entrypoint_test_root" == /tmp/comms-entrypoints-test.* ]] || return 1
  rm -rf -- "$entrypoint_test_root"
}
trap cleanup EXIT

export XDG_STATE_HOME="$entrypoint_test_root/xdg-state"
export COMMS_APP_CACHE_ROOT="$entrypoint_test_root/cache"
# Exercise default state-root resolution even when the parent development
# environment pins a profile for normal app launches.
unset COMMS_APP_STATE_ROOT COMMS_APP_RUNTIME_ROOT

help_output="$("$repo_source/run.sh" help)"

grep -Fq './run.sh                            Set up, build, and launch the desktop app' \
  <<<"$help_output"
grep -Fq './run.sh two                        Launch two isolated browser peers' \
  <<<"$help_output"
grep -Fq './run.sh android [options]          Clean, build, install, clear data, and launch Android' \
  <<<"$help_output"

legacy_commands=(
  desktop
  run
  launch-desktop
  launch-native
  test-two-hosts
  android-run
  android-device
  android-load
  cache-status
  clean-build-cache
)
for legacy_command in "${legacy_commands[@]}"; do
  if "$repo_source/run.sh" "$legacy_command" >/dev/null 2>&1; then
    echo "Legacy command unexpectedly remains active: $legacy_command" >&2
    exit 1
  fi
done

if rg -q 'run\.sh desktop([[:space:]`]|$)|run\.ps1 desktop([[:space:]`]|$)' \
  "$repo_source/README.md" "$repo_source/issues.md"; then
  echo "Documentation still contains a redundant named desktop launch." >&2
  exit 1
fi
if rg -q 'ValidateSet\("desktop"|"run" \{ Start-CommsApp' "$repo_source/run.ps1"; then
  echo "The Windows runner still contains a redundant named desktop launch." >&2
  exit 1
fi
if rg -q '"tauri"[[:space:]]*:' "$repo_source/apps/client/package.json"; then
  echo "The frontend package still exposes a second Tauri CLI entry point." >&2
  exit 1
fi

if rg -q 'secure-comms-client|launch_native_desktop_instances' \
  "$repo_source/scripts/run/native-desktop.sh"; then
  echo "Desktop launch still contains the superseded Tauri window path." >&2
  exit 1
fi
grep -Fq -- '--launch-browser' "$repo_source/scripts/run/native-desktop.sh"
grep -Fq 'secure-comms-backend' "$repo_source/scripts/run/native-desktop.sh"

grep -Fq 'run_native_desktop_project 1 "$@"' "$repo_source/run.sh"
grep -Fq 'run_native_desktop_project 2 "$@"' "$repo_source/run.sh"

state_status="$(
  "$repo_source/run.sh" cache status
)"
grep -Fq \
  "persistent state:  $entrypoint_test_root/xdg-state/comms-app/profiles" \
  <<<"$state_status"

passive_state_home="$entrypoint_test_root/passive-state"
XDG_STATE_HOME="$passive_state_home" \
  COMMS_APP_CACHE_ROOT="$entrypoint_test_root/passive-cache" \
  "$repo_source/run.sh" cache status >/dev/null
if [[ -e "$passive_state_home/comms-app/profiles" ]]; then
  echo "A read-only diagnostic unexpectedly created persistent app state." >&2
  exit 1
fi

echo "Launch entry-point redundancy tests passed."
