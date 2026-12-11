#!/usr/bin/env bash

set -euo pipefail

# Public launch workflows. Desktop uses the native Rust backend plus the host's
# default browser; Android retains the Tauri shell.

install_project_rust_toolchain() {
  local channel installed_components installed_toolchains
  local -a missing_components=()
  command -v rustup >/dev/null 2>&1 || {
    echo "Missing rustup. Install it from https://rustup.rs, then run this command again." >&2
    return 127
  }
  channel="$required_rust_version"
  [[ -n "$channel" ]] || {
    echo "Could not read the pinned Rust version from rust-toolchain.toml." >&2
    return 2
  }
  echo "Preparing Rust ${channel}…"
  installed_toolchains="$(rustup toolchain list)" || return
  if awk '{ print $1 }' <<<"$installed_toolchains" \
    | grep -Eq "^${channel//./\\.}(-|$)"; then
    echo "      Rust $channel is already installed in the project cache."
  else
    rustup toolchain install "$channel" --profile minimal \
      --component clippy --component rustfmt || return
  fi
  installed_components="$(rustup component list --toolchain "$channel" --installed)" || return
  grep -Eq '^clippy-' <<<"$installed_components" || missing_components+=(clippy)
  grep -Eq '^rustfmt-' <<<"$installed_components" || missing_components+=(rustfmt)
  if [[ ${#missing_components[@]} -gt 0 ]]; then
    rustup component add --toolchain "$channel" "${missing_components[@]}" || return
  fi
  check_rust_toolchain
}

setup_common_project() {
  echo "Checking required tools…"
  check_node_toolchain || return
  install_project_rust_toolchain || return
  echo "Preparing application dependencies…"
  install_node_dependencies
}

prepare_desktop_project() {
  [[ $# -eq 0 ]] || {
    echo "Desktop preparation does not accept additional arguments." >&2
    return 2
  }
  echo "Checking desktop requirements…"
  desktop_host_doctor || return
  setup_common_project
}

setup_desktop_project() {
  prepare_desktop_project "$@" || return
  echo "Setup complete. Start the app with: ./run.sh"
}

run_native_desktop_project() {
  local instance_count="$1"
  shift
  [[ $# -eq 0 || ($# -eq 1 && "$instance_count" == 1 && "$1" == --restore-session) ]] || {
    echo "Unsupported desktop launch arguments." >&2
    return 2
  }
  echo "Starting Secure Comms. Setup runs automatically."
  prepare_desktop_project || return
  echo "Building and opening the app…"
  launch_desktop_browser_instances "$instance_count" "$@"
}

run_android_project() {
  echo "Preparing the Android app. Existing app data is preserved unless explicitly reset."
  echo "Missing Android setup steps will run automatically."
  android_run "$@"
}

manage_cache() {
  local action="${1:-status}"
  [[ $# -eq 0 ]] || shift
  case "$action" in
    status)
      [[ $# -eq 0 ]] || {
        echo "Usage: ./run.sh cache status" >&2
        return 2
      }
      cache_status
      ;;
    clean)
      [[ $# -eq 0 ]] || {
        echo "Usage: ./run.sh cache clean" >&2
        return 2
      }
      echo "Removing rebuildable output only. App data and downloaded dependencies are preserved."
      clear_generated_build_caches
      ;;
    prune)
      [[ $# -le 1 ]] || {
        echo "Usage: ./run.sh cache prune [DAYS]" >&2
        return 2
      }
      prune_old_build_caches "${1:-30}"
      ;;
    *)
      echo "Unknown cache action: $action" >&2
      echo "Choose status, clean, or prune." >&2
      return 2
      ;;
  esac
}
