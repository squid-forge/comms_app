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

desktop_doctor() {
  if [[ $# -ne 0 ]]; then
    echo "Usage: ./run.sh desktop-doctor" >&2
    return 2
  fi

  local failed=0 browser_launcher="" session_bus_socket=""
  echo "Desktop Rust/browser check ($(uname -s))"
  if check_node_toolchain; then
    echo "Node.js runtime: $(node --version)"
  else
    failed=1
  fi
  if check_rust_toolchain; then
    echo "Rust compiler: $(rustc --version)"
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
