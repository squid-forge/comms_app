#!/usr/bin/env bash

set -euo pipefail

repo_source="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

# shellcheck source=scripts/run/workflow.sh
source "$repo_source/scripts/run/workflow.sh"

# A handled setup error must still stop before subsequent Rust operations.
required_rust_version=1.97.0
rustup() {
  case "$*" in
    'toolchain list') return 0 ;;
    'toolchain install '*) return 19 ;;
    'component list '*) printf '%s\n' clippy-host rustfmt-host ;;
    *) return 0 ;;
  esac
}
check_rust_toolchain() { return 0; }
if install_project_rust_toolchain >/dev/null 2>&1; then
  echo "A failed Rust installation unexpectedly succeeded." >&2
  exit 1
else
  [[ "$?" == 19 ]]
fi

events=()
failed_step=""
check_node_toolchain() {
  events+=(node)
  [[ "$failed_step" != node ]]
}
install_project_rust_toolchain() {
  events+=(rust)
  [[ "$failed_step" != rust ]]
}
install_node_dependencies() {
  events+=(npm)
  [[ "$failed_step" != npm ]]
}
desktop_host_doctor() {
  events+=(host)
  [[ "$failed_step" != host ]]
}
android_run() {
  [[ "$#" == 2 ]]
  [[ "$1" == "--target" ]]
  [[ "$2" == "aarch64" ]]
  events+=(android-preserve)
}
launch_desktop_browser_instances() {
  events+=("browser-$1")
  if [[ $# -gt 1 ]]; then
    events+=("$2")
  fi
}

run_native_desktop_project 1
[[ "${events[*]}" == "host node rust npm browser-1" ]]

events=()
run_native_desktop_project 1 --restore-session
[[ "${events[*]}" == "host node rust npm browser-1 --restore-session" ]]

events=()
run_native_desktop_project 2
[[ "${events[*]}" == "host node rust npm browser-2" ]]

# Exercise failures in a conditional, where Bash disables implicit errexit.
for failed_step in host node rust npm; do
  for workflow in setup_desktop_project 'run_native_desktop_project 1'; do
    events=()
    if $workflow >/dev/null 2>&1; then
      echo "Workflow continued after failed $failed_step: $workflow" >&2
      exit 1
    fi
    case "$failed_step" in
      host) [[ "${events[*]}" == host ]] ;;
      node) [[ "${events[*]}" == 'host node' ]] ;;
      rust) [[ "${events[*]}" == 'host node rust' ]] ;;
      npm) [[ "${events[*]}" == 'host node rust npm' ]] ;;
    esac
  done
done
failed_step=""

events=()
run_android_project --target aarch64
[[ "${events[*]}" == "android-preserve" ]]

if setup_desktop_project unexpected >/dev/null 2>&1; then
  echo "Desktop setup unexpectedly accepted a target selector." >&2
  exit 1
fi

if run_native_desktop_project 2 unexpected >/dev/null 2>&1; then
  echo "Two-instance launch unexpectedly accepted backend arguments." >&2
  exit 1
fi

echo "Unified launch workflow tests passed."
