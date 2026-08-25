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
  channel="$(android_rust_toolchain_channel)"
  [[ -n "$channel" ]] || {
    echo "Could not read the pinned Rust version from rust-toolchain.toml." >&2
    return 2
  }
  echo "[2/4] Installing or refreshing the project Rust toolchain ($channel)…"
  installed_toolchains="$(rustup toolchain list)"
  if awk '{ print $1 }' <<<"$installed_toolchains" \
    | grep -Eq "^${channel//./\\.}(-|$)"; then
    echo "      Rust $channel is already installed in the project cache."
  else
    rustup toolchain install "$channel" --profile minimal \
      --component clippy --component rustfmt
  fi
  installed_components="$(rustup component list --toolchain "$channel" --installed)"
  grep -Eq '^clippy-' <<<"$installed_components" || missing_components+=(clippy)
  grep -Eq '^rustfmt-' <<<"$installed_components" || missing_components+=(rustfmt)
  if [[ ${#missing_components[@]} -gt 0 ]]; then
    rustup component add --toolchain "$channel" "${missing_components[@]}"
  fi
  check_rust_toolchain
}

setup_common_project() {
  echo "[1/4] Checking Node.js, npm, and rustup…"
  check_node_toolchain
  install_project_rust_toolchain
  echo "[3/4] Installing the exact JavaScript dependencies from the lockfile…"
  install_node_dependencies
}

prepare_desktop_project() {
  [[ $# -eq 0 ]] || {
    echo "Desktop preparation does not accept additional arguments." >&2
    return 2
  }
  setup_common_project
  echo "[4/4] Checking this computer's desktop build requirements…"
  desktop_doctor
}

setup_desktop_project() {
  prepare_desktop_project "$@" || return
  echo "Setup complete. Start the app with: ./run.sh"
}

run_native_desktop_project() {
  local instance_count="$1"
  shift
  [[ $# -eq 0 ]] || {
    echo "Desktop launch does not accept backend arguments." >&2
    return 2
  }
  echo "Preparing the desktop Rust/browser app. Setup is automatic and safe to rerun."
  prepare_desktop_project
  echo "[5/5] Building and opening $instance_count local browser instance(s)…"
  launch_desktop_browser_instances "$instance_count"
}

run_clean_android_project() {
  echo "Preparing a clean Android app. Build output and installed app data will be reset."
  echo "Missing Android setup steps will run automatically."
  android_run --clean --clear-app-data "$@"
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
