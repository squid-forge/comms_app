#!/usr/bin/env bash

set -euo pipefail

repo_source="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
test_tmp_root="$(cd "${TMPDIR:-/tmp}" && pwd -P)"
fixture_root="$(mktemp -d "$test_tmp_root/comms-cache-test.XXXXXX")"

cleanup() {
  local normalized=""
  normalized="$(realpath -m -- "$fixture_root")" || return 1
  if [[ "$normalized" != "$fixture_root" || "$normalized" != "$test_tmp_root"/comms-cache-test.* || ! -d "$normalized" ]]; then
    echo "Refusing unsafe cache-test cleanup path: $normalized" >&2
    return 1
  fi
  rm -rf -- "$normalized"
}
trap cleanup EXIT

repo_root="$fixture_root/repository"
tauri_app_dir="$repo_root/apps/client"
tauri_src_dir="$tauri_app_dir/src-tauri"
project_cache_root="$fixture_root/managed/cache"
CARGO_TARGET_DIR="$fixture_root/managed/target"
gradle_project_cache="$fixture_root/managed/gradle-project"
comms_state_root="$fixture_root/managed/state"
comms_runtime_root="$fixture_root/managed/runtime"
android_build_paths=("$tauri_src_dir/gen/android/app/build")
tauri_android_generated_paths=()

# shellcheck source=scripts/run/cache.sh
source "$repo_source/scripts/run/cache.sh"

ignore_guard_root="$fixture_root/managed/ignore-guard"
mkdir -p "$ignore_guard_root"
ensure_cache_ignore_guard "$ignore_guard_root"
[[ "$(<"$ignore_guard_root/.gitignore")" == $'*\n!.gitignore' ]]
touch -d '40 days ago' "$ignore_guard_root/.gitignore"
guard_mtime="$(stat -c '%Y' "$ignore_guard_root/.gitignore")"
ensure_cache_ignore_guard "$ignore_guard_root"
[[ "$(stat -c '%Y' "$ignore_guard_root/.gitignore")" == "$guard_mtime" ]]
printf '%s\n' stale >"$ignore_guard_root/.gitignore"
ensure_cache_ignore_guard "$ignore_guard_root"
[[ "$(<"$ignore_guard_root/.gitignore")" == $'*\n!.gitignore' ]]
guard_target="$fixture_root/managed/guard-target"
linked_guard_root="$fixture_root/managed/linked-ignore-guard"
mkdir -p "$linked_guard_root"
printf '%s\n' unchanged >"$guard_target"
ln -s "$guard_target" "$linked_guard_root/.gitignore"
if ensure_cache_ignore_guard "$linked_guard_root" >/dev/null 2>&1; then
  echo "Cache ignore setup accepted a linked guard path." >&2
  exit 1
fi
[[ "$(<"$guard_target")" == unchanged ]]

old_profile="$CARGO_TARGET_DIR/old-profile"
mixed_profile="$CARGO_TARGET_DIR/mixed-profile"
recent_profile="$CARGO_TARGET_DIR/recent-profile"
download_cache="$fixture_root/managed/cargo-home/registry"
mkdir -p \
  "$old_profile" "$mixed_profile" "$recent_profile" \
  "$download_cache" "$comms_state_root"
touch "$old_profile/artifact" "$mixed_profile/recent-artifact" \
  "$recent_profile/artifact" "$download_cache/crate" "$comms_state_root/profile"
touch -d '40 days ago' "$old_profile/artifact" "$old_profile" \
  "$mixed_profile" "$download_cache/crate" "$download_cache" \
  "$comms_state_root/profile" "$comms_state_root"

prune_old_build_caches 30

[[ ! -e "$old_profile" ]]
[[ -f "$mixed_profile/recent-artifact" ]]
[[ -f "$recent_profile/artifact" ]]
[[ -f "$download_cache/crate" ]]
[[ -f "$comms_state_root/profile" ]]

if prune_old_build_caches 0 >/dev/null 2>&1; then
  echo "Cache pruning accepted an invalid zero-day age." >&2
  exit 1
fi

client_dependencies="$tauri_app_dir/node_modules"
generated_paths=(
  "$tauri_app_dir/dist"
  "$tauri_app_dir/coverage"
  "$tauri_app_dir/playwright-report"
  "$tauri_app_dir/test-results"
)
mkdir -p "$client_dependencies" "${generated_paths[@]}"
touch "$client_dependencies/package" "$download_cache/crate" "$comms_state_root/profile"
for path in "${generated_paths[@]}"; do
  touch "$path/artifact"
done

clear_generated_build_caches >/dev/null

for path in "$CARGO_TARGET_DIR" "${generated_paths[@]}"; do
  [[ ! -e "$path" ]]
done
[[ -f "$client_dependencies/package" ]]
[[ -f "$download_cache/crate" ]]
[[ -f "$comms_state_root/profile" ]]

profile_default="$comms_state_root/desktop-default"
profile_peer_a="$comms_state_root/desktop-peer-a"
profile_peer_b="$comms_state_root/desktop-peer-b"
mkdir -p "$profile_default" "$profile_peer_a" "$profile_peer_b"
touch "$profile_default/state" "$profile_peer_a/state" "$profile_peer_b/state" \
  "$comms_state_root/shared-artifact"

if clear_runtime_profile unknown-profile >/dev/null 2>&1; then
  echo "Scoped profile cleanup accepted an unknown profile." >&2
  exit 1
fi

clear_runtime_profile peer-a >/dev/null

[[ ! -e "$profile_peer_a" ]]
[[ -f "$profile_default/state" ]]
[[ -f "$profile_peer_b/state" ]]
[[ -f "$comms_state_root/shared-artifact" ]]

echo "Build-cache cleanup, profile scoping, and pruning tests passed."
