#!/usr/bin/env bash

set -euo pipefail

required_node_version="$(tr -d '[:space:]' <"$repo_root/.node-version")"
required_rust_version="$(
  awk -F'"' '/^[[:space:]]*channel[[:space:]]*=/ { print $2; exit }' \
    "$repo_root/rust-toolchain.toml"
)"
if [[ ! "$required_node_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Could not read a semantic Node.js version from .node-version." >&2
  exit 2
fi
if [[ ! "$required_rust_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Could not read a semantic Rust version from rust-toolchain.toml." >&2
  exit 2
fi
readonly required_node_version required_rust_version

check_node_toolchain() {
  local node_version
  command -v node >/dev/null 2>&1 || {
    echo "Missing Node.js $required_node_version." >&2
    return 127
  }
  command -v npm >/dev/null 2>&1 || {
    echo "Missing npm for Node.js $required_node_version." >&2
    return 127
  }
  node_version="$(node --version | sed 's/^v//')"
  if ! version_at_least "$node_version" "$required_node_version"; then
    echo "Node.js $node_version is too old; this project requires Node.js $required_node_version or newer." >&2
    return 2
  fi
}

check_rust_toolchain() {
  local rust_version
  command -v cargo >/dev/null 2>&1 || {
    echo "Missing cargo; install rustup and Rust $required_rust_version." >&2
    return 127
  }
  command -v rustc >/dev/null 2>&1 || {
    echo "Missing rustc; install rustup and Rust $required_rust_version." >&2
    return 127
  }
  rust_version="$(rustc --version | awk '{print $2}')"
  if ! version_at_least "$rust_version" "$required_rust_version"; then
    echo "Rust $rust_version is too old; this project requires Rust $required_rust_version or newer." >&2
    echo "Use rustup so rust-toolchain.toml can select the pinned compiler." >&2
    return 2
  fi
}

check_required_toolchains() {
  local failed=0
  check_node_toolchain || failed=1
  check_rust_toolchain || failed=1
  return "$failed"
}

prepend_trusted_tool_dir() {
  local directory="$1" label="$2" inspected mode="" mode_bits owner parent
  local effective_uid
  [[ -d "$directory" ]] || return 0
  directory="$(realpath -- "$directory")"
  effective_uid="$(id -u)"
  inspected="$directory"
  while :; do
    mode="$(stat -c '%a' -- "$inspected")" || {
      echo "Could not inspect $label path permissions: $inspected" >&2
      return 1
    }
    owner="$(stat -c '%u' -- "$inspected")" || return 1
    mode_bits=$((8#$mode))
    if [[ "$inspected" == "$directory" && "$owner" != 0 && "$owner" != "$effective_uid" ]]; then
      echo "Refusing to trust $label through a path owned by uid $owner: $inspected" >&2
      return 1
    fi
    if ((mode_bits & 0022)) && { [[ "$inspected" == "$directory" ]] || ! ((mode_bits & 01000)); }; then
      echo "Refusing to trust $label through group/other-writable path: $inspected" >&2
      return 1
    fi
    [[ "$inspected" == / ]] && break
    parent="${inspected%/*}"
    inspected="${parent:-/}"
  done
  export PATH="$directory:$PATH"
}

resolve_runner_path() {
  local path="$1"
  if [[ "$path" == /* ]]; then
    realpath -m -- "$path"
  else
    realpath -m -- "$repo_root/$path"
  fi
}

cache_status() {
  local paths=(
    "$host_cargo_home" "$project_cache_root/rustup-home" "$host_gradle_home"
    "$host_npm_cache" "$host_android_user_home" "$comms_state_root"
    "$comms_runtime_root" "$CARGO_TARGET_DIR" "$repo_root/target"
    "$tauri_src_dir/target" "${android_build_paths[@]}" "$gradle_project_cache"
    "$tauri_app_dir/dist" "$tauri_app_dir/coverage"
    "$tauri_app_dir/playwright-report" "$tauri_app_dir/test-results"
    "$tauri_app_dir/node_modules" "$repo_root/node_modules"
  )
  local path
  echo "Build storage policy:"
  echo "  generated root:    $project_cache_root"
  echo "  Cargo target:      $CARGO_TARGET_DIR"
  echo "  Gradle project:    $gradle_project_cache"
  echo "  runtime cache:     $comms_runtime_root"
  echo "  persistent state:  $comms_state_root"
  if [[ "$project_cache_root" == "$default_project_cache_root" ]]; then
    echo "  ignore guard:      $project_cache_root/.gitignore"
  else
    echo "  ignore guard:      external cache root (no file written)"
  fi
  echo "  Cargo downloads:   $host_cargo_home (runner-managed)"
  echo "  Rust toolchains:   $project_cache_root/rustup-home (setup/run/Android)"
  echo "  Gradle downloads:  $host_gradle_home (runner-managed)"
  echo "  npm downloads:     $host_npm_cache (runner-managed)"
  echo "  Android settings:  $host_android_user_home (runner-managed)"
  echo
  echo "Current cache and generated-output usage:"
  for path in "${paths[@]}"; do
    [[ -e "$path" ]] && du -sh -- "$path"
  done
  echo
  df -h -- "$repo_root"
}
