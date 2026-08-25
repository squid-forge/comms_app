#!/usr/bin/env bash

set -euo pipefail

repo_source="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
fixture_root="$(mktemp -d /tmp/comms-cache-test.XXXXXX)"

cleanup() {
  local normalized=""
  normalized="$(realpath -m -- "$fixture_root")" || return 1
  if [[ "$normalized" != /tmp/comms-cache-test.* || ! -d "$normalized" || -L "$normalized" ]]; then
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

echo "Age-based build-cache pruning tests passed."
