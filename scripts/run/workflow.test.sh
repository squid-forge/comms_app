#!/usr/bin/env bash

set -euo pipefail

repo_source="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

# shellcheck source=scripts/run/workflow.sh
source "$repo_source/scripts/run/workflow.sh"

events=()
setup_common_project() { events+=(setup-common); }
desktop_doctor() { events+=(desktop-doctor); }
android_run() {
  [[ "$1" == "--clean" ]]
  [[ "$2" == "--clear-app-data" ]]
  [[ "$3" == "--target" ]]
  [[ "$4" == "aarch64" ]]
  events+=(android-clean)
}
launch_desktop_browser_instances() {
  events+=("browser-$1")
}

run_native_desktop_project 1
[[ "${events[*]}" == "setup-common desktop-doctor browser-1" ]]

events=()
run_native_desktop_project 2
[[ "${events[*]}" == "setup-common desktop-doctor browser-2" ]]

events=()
run_clean_android_project --target aarch64
[[ "${events[*]}" == "android-clean" ]]

if setup_desktop_project unexpected >/dev/null 2>&1; then
  echo "Desktop setup unexpectedly accepted a target selector." >&2
  exit 1
fi

if run_native_desktop_project 2 unexpected >/dev/null 2>&1; then
  echo "Two-instance launch unexpectedly accepted backend arguments." >&2
  exit 1
fi

echo "Unified launch workflow tests passed."
