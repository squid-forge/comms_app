#!/usr/bin/env bash

set -euo pipefail

# Install npm dependencies without allowing npm ci to remove the last usable
# tree. The fixed staging and backup names make an interrupted transaction
# recoverable on the next invocation and make concurrent setup visible.

readonly node_dependency_stamp_name=".comms-lock-fingerprint"

node_dependency_fingerprint() {
  {
    sha256sum "$tauri_app_dir/package.json" "$tauri_app_dir/package-lock.json" \
      | awk '{ print $1 }' || return
    node --version || return
    npm --version || return
    uname -s || return
    uname -m
  } | sha256sum | awk '{ print $1 }'
}

node_dependencies_match() {
  local expected="$1" stamp="$tauri_app_dir/node_modules/$node_dependency_stamp_name"
  [[ -d "$tauri_app_dir/node_modules" && ! -L "$tauri_app_dir/node_modules" ]] \
    && [[ -f "$tauri_app_dir/node_modules/.package-lock.json" ]] \
    && [[ -f "$stamp" && ! -L "$stamp" ]] \
    && [[ "$(<"$stamp")" == "$expected" ]]
}

recover_node_dependency_install() {
  local expected="$1" path
  local stage="$tauri_app_dir/.comms-node-install"
  local backup="$tauri_app_dir/.comms-node-modules-backup"
  local current="$tauri_app_dir/node_modules"
  local owner_pid=""

  for path in "$stage" "$backup" "$current"; do
    if [[ -L "$path" ]]; then
      echo "Refusing linked npm dependency transaction path: $path" >&2
      return 1
    fi
  done

  if [[ -d "$backup" ]]; then
    if node_dependencies_match "$expected"; then
      remove_cache_paths "$backup" || return
    else
      if [[ -e "$current" ]]; then
        remove_cache_paths "$current" || return
      fi
      mv -- "$backup" "$current" || return
      echo "Recovered the previous npm dependency tree after an interrupted install."
    fi
  fi

  if [[ -d "$stage" ]]; then
    if [[ -f "$stage/owner.pid" ]]; then
      owner_pid="$(<"$stage/owner.pid")"
    fi
    if [[ "$owner_pid" =~ ^[1-9][0-9]*$ ]] \
      && [[ "$owner_pid" != "$$" ]] \
      && kill -0 "$owner_pid" 2>/dev/null; then
      echo "Another npm dependency install is still running as process $owner_pid." >&2
      return 1
    fi
    remove_cache_paths "$stage" || return
    echo "Removed an incomplete npm dependency staging tree."
  fi
}

install_node_dependencies() {
  local expected stage backup current
  check_node_toolchain || return
  expected="$(node_dependency_fingerprint)" || return
  stage="$tauri_app_dir/.comms-node-install"
  backup="$tauri_app_dir/.comms-node-modules-backup"
  current="$tauri_app_dir/node_modules"

  recover_node_dependency_install "$expected" || return
  if node_dependencies_match "$expected"; then
    echo "Exact npm dependencies already match package-lock.json; install skipped."
    return 0
  fi

  if ! mkdir -- "$stage"; then
    echo "Could not reserve the npm dependency staging directory: $stage" >&2
    return 1
  fi
  printf '%s\n' "$$" >"$stage/owner.pid" || return
  cp -- "$tauri_app_dir/package.json" "$tauri_app_dir/package-lock.json" "$stage/" || return

  if ! (cd "$stage" && npm ci --no-audit --no-fund); then
    echo "npm ci failed; the previous dependency tree was preserved." >&2
    remove_cache_paths "$stage" || return
    return 1
  fi
  if [[ ! -d "$stage/node_modules" || ! -f "$stage/node_modules/.package-lock.json" ]]; then
    echo "npm ci did not produce a complete dependency tree; the previous tree was preserved." >&2
    remove_cache_paths "$stage" || return
    return 1
  fi
  printf '%s\n' "$expected" >"$stage/node_modules/$node_dependency_stamp_name" || return

  if [[ -e "$current" ]]; then
    mv -- "$current" "$backup" || return
  fi
  if ! mv -- "$stage/node_modules" "$current"; then
    if [[ -d "$backup" && ! -e "$current" ]]; then
      mv -- "$backup" "$current" || return
    fi
    echo "Could not activate the new npm dependency tree; the previous tree was restored." >&2
    remove_cache_paths "$stage" || return
    return 1
  fi
  remove_cache_paths "$stage" "$backup" || return
  echo "Installed exact npm dependencies from apps/client/package-lock.json."
}
