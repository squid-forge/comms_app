#!/usr/bin/env bash

set -euo pipefail

repo_source="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

# shellcheck source=scripts/run/desktop.sh
source "$repo_source/scripts/run/desktop.sh"

[[ "$(DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/session-bus linux_session_bus_socket)" == "/tmp/session-bus" ]]
[[ "$(DBUS_SESSION_BUS_ADDRESS= XDG_RUNTIME_DIR=/run/user/123 linux_session_bus_socket)" == "/run/user/123/bus" ]]

events=()
desktop_doctor() { events+=(desktop-doctor); }
build_web() { events+=(build-web); }
cargo() { events+=("cargo:$*"); }
desktop_check >/dev/null
[[ "${events[*]}" == "desktop-doctor build-web cargo:check --locked -p secure-comms-backend --all-targets" ]]

echo "Desktop Rust/browser policy tests passed."
