#!/usr/bin/env bash

set -euo pipefail

# Cache cleanup helpers sourced by run.sh; paths are resolved by the runner
# before any function here is invoked.

path_is_same_or_within() {
  local path="$1" root="$2"
  [[ "$path" == "$root" || ("$root" != "/" && "$path" == "$root/"*) ]]
}

path_is_same_or_ancestor_of() {
  local path="$1" target="$2"
  [[ "$path" == "$target" || ("$path" != "/" && "$target" == "$path/"*) ]]
}

ensure_cache_ignore_guard() {
  local cache_root="$1" guard_path temporary_guard expected_guard current_guard=""
  expected_guard=$'*\n!.gitignore'
  guard_path="$cache_root/.gitignore"

  if [[ -e "$guard_path" || -L "$guard_path" ]]; then
    if [[ ! -f "$guard_path" || -L "$guard_path" ]]; then
      echo "Refusing non-regular cache ignore guard: $guard_path" >&2
      return 1
    fi
    if [[ -r "$guard_path" ]]; then
      current_guard="$(<"$guard_path")"
    fi
    [[ "$current_guard" == "$expected_guard" ]] && return 0
  fi

  temporary_guard="$(mktemp "$cache_root/.gitignore.XXXXXX")" || {
    echo "Could not create the cache ignore guard safely." >&2
    return 1
  }
  if ! printf '%s\n' '*' '!.gitignore' >"$temporary_guard"; then
    rm -f -- "$temporary_guard"
    echo "Could not write the cache ignore guard safely." >&2
    return 1
  fi
  chmod 0644 "$temporary_guard"
  mv -f -- "$temporary_guard" "$guard_path"
}

cache_path_is_safe() {
  local normalized="$1" protected normalized_home="" relative_path
  local -a protected_trees=(
    "/Applications" "/Library" "/System" "/bin" "/boot" "/dev" "/etc"
    "/lib" "/lib64" "/nix" "/opt/homebrew" "/private/etc"
    "/private/var/db" "/private/var/log" "/private/var/run" "/proc" "/run"
    "/sbin" "/snap" "/sys" "/usr" "/var/lib" "/var/log" "/var/run"
    "/var/spool"
  )
  local -a top_level_roots=(
    "/home" "/Users" "/media" "/mnt" "/opt" "/root" "/srv" "/tmp"
    "/var" "/workspace" "/Volumes" "/private" "/private/tmp" "/private/var"
  )

  [[ -n "$normalized" && "$normalized" == /* && "$normalized" != "/" ]] || return 1
  # A direct child of / is still too broad (for example /data); app-specific
  # paths must be at least one level below a top-level mount or directory.
  [[ "${normalized%/*}" != "" ]] || return 1

  for protected in "${protected_trees[@]}"; do
    path_is_same_or_within "$normalized" "$protected" && return 1
  done

  if [[ -n "${HOME:-}" ]]; then
    normalized_home="$(realpath -m -- "$HOME")"
  fi
  # Do not cross into another user's home. The current user's app-specific
  # descendants are allowed, but HOME itself and its ancestors are rejected.
  for protected in /home /Users /root /private/var/root; do
    if path_is_same_or_within "$normalized" "$protected"; then
      if [[ -z "$normalized_home" ]] \
        || ! path_is_same_or_within "$normalized" "$normalized_home"; then
        return 1
      fi
    fi
  done

  for protected in "${top_level_roots[@]}"; do
    [[ "$normalized" == "$protected" ]] && return 1
  done
  path_is_same_or_ancestor_of "$normalized" "$repo_root" && return 1
  if [[ -n "$normalized_home" ]]; then
    path_is_same_or_ancestor_of "$normalized" "$normalized_home" && return 1
  fi

  # Under HOME, a cleanup target must be at least two components down
  # (`.local/state`, not `.local`); elsewhere it must be at least three
  # components from `/` (`/mnt/app/cache`, not `/mnt/cache`).
  if [[ -n "$normalized_home" ]] \
    && path_is_same_or_within "$normalized" "$normalized_home"; then
    relative_path="${normalized#"$normalized_home"/}"
    [[ "$relative_path" == */* ]] || return 1
  else
    relative_path="${normalized#/}"
    [[ "$relative_path" == */*/* ]] || return 1
  fi
}

remove_cache_paths() {
  local path normalized
  local -a removable_paths=()

  # Validate the entire set before deleting anything so one unsafe override
  # cannot leave a cleanup operation half-complete.
  for path in "$@"; do
    [[ -e "$path" || -L "$path" ]] || continue
    if ! normalized="$(realpath -m -- "$path")" \
      || ! cache_path_is_safe "$normalized"; then
      echo "Refusing to remove unsafe cache path: $path (normalized: ${normalized:-unresolved})" >&2
      return 1
    fi
    removable_paths+=("$path")
  done

  for path in "${removable_paths[@]}"; do
    if ! rm -rf -- "$path"; then
      echo "Could not remove cache path: $path" >&2
      return 1
    fi
  done
}

clear_generated_build_caches() {
  local paths=(
    "$CARGO_TARGET_DIR"
    "$repo_root/target"
    "$tauri_src_dir/target"
    "${android_build_paths[@]}"
    "$gradle_project_cache"
    "$tauri_app_dir/dist"
    "$tauri_app_dir/coverage"
    "$tauri_app_dir/playwright-report"
    "$tauri_app_dir/test-results"
    "${tauri_android_generated_paths[@]}"
  )
  remove_cache_paths "${paths[@]}"
  echo "Removed generated Rust, web, browser-test, and Android build output."
  echo "npm dependencies and persistent application data were preserved."
}

append_unique_cache_path() {
  local path="$1" normalized existing
  if [[ -L "$path" ]]; then
    echo "Refusing linked cache entry while pruning: $path" >&2
    return 1
  fi
  normalized="$(realpath -m -- "$path")" || return 1
  for existing in "${prunable_normalized_paths[@]}"; do
    [[ "$existing" == "$normalized" ]] && return 0
  done
  prunable_normalized_paths+=("$normalized")
  prunable_cache_paths+=("$path")
}

collect_prunable_build_cache_paths() {
  local root path
  local -a cargo_target_roots=(
    "$CARGO_TARGET_DIR"
    "$repo_root/target"
    "$tauri_src_dir/target"
  )
  local -a fixed_build_paths=(
    "${android_build_paths[@]}"
    "$gradle_project_cache"
    "$tauri_app_dir/dist"
    "$tauri_app_dir/coverage"
    "$tauri_app_dir/playwright-report"
    "$tauri_app_dir/test-results"
    "${tauri_android_generated_paths[@]}"
  )
  local -a discovered=()

  prunable_cache_paths=()
  # Cargo profile/target directories are independent rebuild units. Expanding
  # them one level lets an old desktop or Android target be reclaimed without
  # discarding a recently used target beside it.
  for root in "${cargo_target_roots[@]}"; do
    [[ -e "$root" || -L "$root" ]] || continue
    if [[ -L "$root" ]]; then
      echo "Refusing linked build-cache root while pruning: $root" >&2
      return 1
    fi
    [[ -d "$root" ]] || continue
    mapfile -d '' -t discovered < <(
      find -P "$root" -mindepth 1 -maxdepth 1 -type d -print0
    )
    for path in "${discovered[@]}"; do
      append_unique_cache_path "$path"
    done
  done
  for path in "${fixed_build_paths[@]}"; do
    [[ -e "$path" || -L "$path" ]] || continue
    append_unique_cache_path "$path"
  done
}

cache_path_changed_after() {
  local path="$1" cutoff_epoch="$2" changed=""
  # Include the root itself so a newly created empty directory is retained.
  changed="$(
    find -P "$path" -xdev -newermt "@$cutoff_epoch" -print -quit 2>/dev/null
  )"
  [[ -n "$changed" ]]
}

prune_old_build_caches() {
  local days="$1" now_epoch cutoff_epoch path
  local -a prunable_cache_paths=() prunable_normalized_paths=() old_paths=()
  if [[ ! "$days" =~ ^[1-9][0-9]*$ ]] || ((days > 36500)); then
    echo "Cache age must be a whole number from 1 through 36500 days." >&2
    return 2
  fi
  now_epoch="$(date +%s)"
  cutoff_epoch=$((now_epoch - days * 86400))
  collect_prunable_build_cache_paths
  for path in "${prunable_cache_paths[@]}"; do
    if ! cache_path_changed_after "$path" "$cutoff_epoch"; then
      old_paths+=("$path")
    fi
  done
  if [[ ${#old_paths[@]} -eq 0 ]]; then
    echo "No rebuildable cache entries have been unchanged for $days days."
    return 0
  fi
  echo "Removing rebuildable cache entries unchanged for $days days:"
  printf '  %s\n' "${old_paths[@]}"
  remove_cache_paths "${old_paths[@]}"
  echo "Old build-cache cleanup complete. Downloads, toolchains, dependencies, and app data were preserved."
}

clear_node_caches() {
  local paths=(
    "$tauri_app_dir/node_modules"
    "$repo_root/node_modules"
  )
  remove_cache_paths "${paths[@]}"
  echo "Removed this project's node_modules. Workspace-local npm downloads were preserved."
}

clear_build_caches() {
  clear_generated_build_caches
  clear_node_caches
  echo "Persistent app state, settings, history, and received files were preserved."
  install_node_dependencies
}

clear_runtime_cache() {
  local path normalized
  for path in "$comms_state_root" "$comms_runtime_root"; do
    normalized="$(realpath -m -- "$path")"
    if [[ "$normalized" == "$project_cache_root/runtime" ||
      "$normalized" == "$project_cache_root/state" ]]; then
      continue
    fi
    if ! cache_path_is_safe "$normalized" \
      || path_is_same_or_within "$normalized" "$repo_root"; then
      echo "Refusing to remove unsafe runtime path: $normalized" >&2
      return 1
    fi
  done
  remove_cache_paths "$comms_state_root" "$comms_runtime_root"
  echo "Removed native runtime state, files, and diagnostics (runner-managed paths)."
}

# Remove one labeled desktop profile instead of every runner-managed profile.
# This is the scoped recovery for a fail-closed profile whose credential-store
# key can no longer be reached (for example after a repository relocation).
clear_runtime_profile() {
  local profile="$1" profile_path
  case "$profile" in
    default | peer-a | peer-b) ;;
    *)
      echo "Unknown profile '$profile'. Use default, peer-a, or peer-b." >&2
      return 2
      ;;
  esac
  profile_path="$comms_state_root/desktop-$profile"
  remove_cache_paths "$profile_path"
  echo "Removed desktop-$profile runtime state, files, and diagnostics."
  echo "Other profiles, caches, and downloads were preserved."
}
