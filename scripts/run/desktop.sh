#!/usr/bin/env bash

set -euo pipefail

linux_session_bus_socket() {
  local address="${DBUS_SESSION_BUS_ADDRESS:-}" socket=""
  if [[ "$address" == unix:path=* ]]; then
    socket="${address#unix:path=}"
    socket="${socket%%,*}"
    socket="${socket%%;*}"
  elif [[ -z "$address" && -n "${XDG_RUNTIME_DIR:-}" ]]; then
    socket="${XDG_RUNTIME_DIR%/}/bus"
  else
    return 1
  fi
  [[ -n "$socket" ]] || return 1
  printf '%s\n' "$socket"
}

default_browser_launcher() {
  case "$(uname -s)" in
    Darwin)
      command -v open
      ;;
    Linux)
      command -v xdg-open 2>/dev/null || command -v gio 2>/dev/null
      ;;
    MINGW* | MSYS* | CYGWIN*)
      command -v rundll32.exe
      ;;
    *)
      return 1
      ;;
  esac
}

desktop_host_doctor() {
  local failed=0 browser_launcher="" session_bus_socket=""
  echo "Desktop host check ($(uname -s))"
  if check_node_toolchain; then
    echo "Node.js runtime: $(node --version)"
  else
    failed=1
  fi
  browser_launcher="$(default_browser_launcher 2>/dev/null || true)"
  if [[ -n "$browser_launcher" ]]; then
    echo "Default-browser launcher: $browser_launcher"
  else
    echo "Missing the OS default-browser launcher (xdg-open or gio on Linux)." >&2
    failed=1
  fi

  case "$(uname -s)" in
    Linux)
      session_bus_socket="$(linux_session_bus_socket 2>/dev/null || true)"
      if [[ -n "$session_bus_socket" && (-S "$session_bus_socket" || -n "${DBUS_SESSION_BUS_ADDRESS:-}") ]]; then
        echo "Desktop credential-service bus: $session_bus_socket"
      else
        echo "Missing desktop session D-Bus; the credential store cannot unlock persistent app state." >&2
        failed=1
      fi
      ;;
    Darwin)
      if command -v xcode-select >/dev/null 2>&1 && xcode-select -p >/dev/null 2>&1; then
        echo "Xcode Command Line Tools: $(xcode-select -p)"
      else
        echo "Missing Xcode Command Line Tools; run: xcode-select --install" >&2
        failed=1
      fi
      ;;
  esac

  [[ "$failed" -eq 0 ]] || return 1
  echo "Desktop host requirements: ready"
}

desktop_doctor() {
  [[ $# -eq 0 ]] || {
    echo "Usage: ./run.sh doctor" >&2
    return 2
  }
  desktop_host_doctor || return
  check_rust_toolchain || return
  echo "Rust compiler: $(rustc --version)"
  echo "Native Rust backend and system-browser runtime: ready"
}

desktop_check() {
  if [[ $# -ne 0 ]]; then
    echo "Usage: ./run.sh desktop-check" >&2
    return 2
  fi
  desktop_doctor
  build_web
  cargo check --locked -p secure-comms-backend --all-targets
  echo "Desktop Rust/browser application: compile check passed"
}

desktop_backend_profile() {
  case "${COMMS_APP_NATIVE_PROFILE:-debug}" in
    debug | release)
      printf '%s\n' "${COMMS_APP_NATIVE_PROFILE:-debug}"
      ;;
    *)
      echo "COMMS_APP_NATIVE_PROFILE must be debug or release." >&2
      return 2
      ;;
  esac
}

desktop_backend_binary() {
  local profile="$1" suffix=""
  [[ "$(uname -s)" == MINGW* || "$(uname -s)" == MSYS* ]] && suffix=".exe"
  printf '%s/%s/secure-comms-backend%s\n' "$CARGO_TARGET_DIR" "$profile" "$suffix"
}

build_desktop_backend() {
  local profile="$1"
  local -a cargo_args=(build --locked -p secure-comms-backend)
  [[ "$profile" == release ]] \
    && cargo_args=(build --locked --release -p secure-comms-backend)
  build_web
  cargo "${cargo_args[@]}"
}

stop_desktop_backend() {
  local pid="${1:-}"
  [[ -n "$pid" ]] || return 0
  kill "$pid" >/dev/null 2>&1 || true
}

prepare_desktop_profile_dir() {
  local profile_name="$1" path owner
  case "$profile_name" in
    desktop-default | desktop-peer-a | desktop-peer-b) ;;
    *)
      echo "Unsupported desktop profile: $profile_name" >&2
      return 2
      ;;
  esac
  owner="$comms_state_root/$profile_name"
  for path in "$comms_state_root" "$owner"; do
    if [[ -L "$path" || (-e "$path" && ! -d "$path") ]]; then
      echo "Refusing linked or non-directory desktop profile path: $path" >&2
      return 1
    fi
    mkdir -p -- "$path"
    [[ -d "$path" && ! -L "$path" ]] || {
      echo "Desktop profile path could not be created safely: $path" >&2
      return 1
    }
  done
  printf '%s\n' "$owner"
}

run_desktop_backend() {
  local binary="$1" profile_name="$2" data_dir="$3"
  "$binary" \
    --host 127.0.0.1 \
    --port 0 \
    --public-dir "$tauri_app_dir/dist" \
    --state-dir "$data_dir" \
    --diagnostics-dir "$data_dir/diagnostics" \
    --instance-label "$profile_name" \
    --launch-browser
}

launch_desktop_browser_instances() {
  local instance_count="$1" profile binary status
  local pid_a="" pid_b=""
  [[ "$instance_count" == 1 || "$instance_count" == 2 ]] || {
    echo "Desktop launch requires one or two instances." >&2
    return 2
  }
  profile="$(desktop_backend_profile)"
  build_desktop_backend "$profile"
  binary="$(desktop_backend_binary "$profile")"
  [[ -x "$binary" && ! -L "$binary" ]] || {
    echo "Desktop backend build did not produce an executable: $binary" >&2
    return 1
  }

  if [[ "$instance_count" == 1 ]]; then
    local data_default
    data_default="$(prepare_desktop_profile_dir desktop-default)"
    echo "Opening Secure Comms in the default browser. Press Ctrl+C here to stop it."
    run_desktop_backend "$binary" desktop-default "$data_default"
    return
  fi

  local data_a data_b
  data_a="$(prepare_desktop_profile_dir desktop-peer-a)"
  data_b="$(prepare_desktop_profile_dir desktop-peer-b)"
  echo "Opening isolated browser peer A…"
  run_desktop_backend "$binary" desktop-peer-a "$data_a" &
  pid_a=$!
  echo "Opening isolated browser peer B…"
  run_desktop_backend "$binary" desktop-peer-b "$data_b" &
  pid_b=$!

  cleanup_desktop_backends() {
    stop_desktop_backend "$pid_a"
    stop_desktop_backend "$pid_b"
  }
  trap cleanup_desktop_backends INT TERM EXIT
  echo "Both peers are running. Press Ctrl+C to stop both local services."
  if wait -n "$pid_a" "$pid_b"; then status=0; else status=$?; fi
  cleanup_desktop_backends
  wait "$pid_a" "$pid_b" >/dev/null 2>&1 || true
  trap - INT TERM EXIT
  return "$status"
}
