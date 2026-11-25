#!/usr/bin/env bash

set -euo pipefail

repo_source="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
test_tmp_root="$(cd "${TMPDIR:-/tmp}" && pwd -P)"
entrypoint_test_root="$(mktemp -d "$test_tmp_root/comms-entrypoints-test.XXXXXXXX")"

cleanup() {
  [[ "$entrypoint_test_root" == "$test_tmp_root"/comms-entrypoints-test.* ]] || return 1
  rm -rf -- "$entrypoint_test_root"
}
trap cleanup EXIT

export XDG_STATE_HOME="$entrypoint_test_root/xdg-state"
export COMMS_APP_CACHE_ROOT="$entrypoint_test_root/cache"
# Exercise default state-root resolution even when the parent development
# environment pins a profile for normal app launches.
unset COMMS_APP_STATE_ROOT COMMS_APP_RUNTIME_ROOT

# Unrelated Android installations must not execute or affect desktop/help.
mkdir -p "$entrypoint_test_root/java/bin"
cat >"$entrypoint_test_root/java/bin/java" <<'EOF_JAVA'
#!/usr/bin/env bash
printf '%s\n' probed >>"$FAKE_JAVA_LOG"
exit 23
EOF_JAVA
chmod +x "$entrypoint_test_root/java/bin/java"
export FAKE_JAVA_LOG="$entrypoint_test_root/java.log"
export COMMS_APP_JAVA_HOME="$entrypoint_test_root/java"
export PATH="$entrypoint_test_root/java/bin:$PATH"

help_output="$("$repo_source/run.sh" help)"

grep -Fq './run.sh                   Prepare and open the app in your browser' <<<"$help_output"
grep -Fq './run.sh android           Build, install, and open on a connected Android device' <<<"$help_output"
grep -Fq './run.sh doctor            Check desktop requirements' <<<"$help_output"
grep -Fq './run.sh help --advanced' <<<"$help_output"
if grep -Fq 'clear-runtime-cache' <<<"$help_output"; then
  echo "Basic help exposes destructive maintenance commands." >&2
  exit 1
fi
for help_flag in --help -h; do
  [[ "$("$repo_source/run.sh" "$help_flag")" == "$help_output" ]]
done
advanced_help="$("$repo_source/run.sh" help --advanced)"
grep -Fq 'clear-runtime-cache' <<<"$advanced_help"
grep -Fq 'COMMS_APP_STATE_ROOT' <<<"$advanced_help"
if "$repo_source/run.sh" help unexpected >/dev/null 2>&1; then
  echo "Help accepted an unsupported option." >&2
  exit 1
fi
if [[ -e "$COMMS_APP_CACHE_ROOT" || -e "$XDG_STATE_HOME" ]]; then
  echo "Help unexpectedly created cache or profile directories." >&2
  exit 1
fi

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
  "$repo_source/README.md"; then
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
  "$repo_source/scripts/run/desktop.sh"; then
  echo "Desktop launch still contains the superseded Tauri window path." >&2
  exit 1
fi
grep -Fq -- '--launch-browser' "$repo_source/scripts/run/desktop.sh"
grep -Fq 'secure-comms-backend' "$repo_source/scripts/run/desktop.sh"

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

# The host can fail diagnosis, but it must never probe Java for desktop use.
"$repo_source/run.sh" doctor >/dev/null 2>&1 || true
if [[ -e "$FAKE_JAVA_LOG" ]]; then
  echo "A desktop or help command unexpectedly probed Android Java tools." >&2
  exit 1
fi

echo "Launch entry-point redundancy tests passed."
