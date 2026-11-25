#!/usr/bin/env bash

set -euo pipefail

test_tmp_root="$(cd "${TMPDIR:-/tmp}" && pwd -P)"
test_root="$(mktemp -d "$test_tmp_root/comms-node-dependencies-test.XXXXXXXX")"
readonly test_root
cleanup() {
  if [[ "$test_root" == "$test_tmp_root"/comms-node-dependencies-test.* && -d "$test_root" && ! -L "$test_root" ]]; then
    rm -rf -- "$test_root"
  fi
}
trap cleanup EXIT

repo_root="$test_root/repository"
tauri_app_dir="$repo_root/apps/client"
fake_bin="$test_root/bin"
mkdir -p "$tauri_app_dir" "$fake_bin"
printf '%s\n' '{"name":"fixture","version":"1.0.0"}' >"$tauri_app_dir/package.json"
printf '%s\n' '{"name":"fixture","lockfileVersion":3}' >"$tauri_app_dir/package-lock.json"

cat >"$fake_bin/node" <<'EOF_NODE'
#!/usr/bin/env bash
printf '%s\n' v24.21.0
EOF_NODE
cat >"$fake_bin/npm" <<'EOF_NPM'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == "--version" ]]; then
  printf '%s\n' 11.5.0
  exit 0
fi
printf '%s\n' ci >>"$FAKE_NPM_LOG"
if [[ "${FAKE_NPM_FAIL:-0}" == 1 ]]; then
  exit 19
fi
mkdir -p node_modules
printf '%s\n' '{"lockfileVersion":3}' >node_modules/.package-lock.json
printf '%s\n' installed >node_modules/fixture.txt
EOF_NPM
chmod +x "$fake_bin/node" "$fake_bin/npm"
export PATH="$fake_bin:$PATH"
export FAKE_NPM_LOG="$test_root/npm.log"

check_node_toolchain() { return 0; }
remove_cache_paths() {
  local path
  for path in "$@"; do
    [[ ! -e "$path" && ! -L "$path" ]] && continue
    [[ "$path" == "$repo_root/"* && ! -L "$path" ]] || return 1
    rm -rf -- "$path"
  done
}

# shellcheck source=node-dependencies.sh
source "$(dirname "${BASH_SOURCE[0]}")/node-dependencies.sh"

install_node_dependencies
[[ "$(wc -l <"$FAKE_NPM_LOG")" -eq 1 ]]
[[ "$(<"$tauri_app_dir/node_modules/fixture.txt")" == installed ]]

# An unchanged repeat and offline-cache launch do not invoke npm.
install_node_dependencies
npm_config_offline=true install_node_dependencies
[[ "$(wc -l <"$FAKE_NPM_LOG")" -eq 1 ]]

# A stale lockfile installs a new tree.
printf '%s\n' '{"name":"fixture","lockfileVersion":3,"packages":{"stale":{}}}' \
  >"$tauri_app_dir/package-lock.json"
install_node_dependencies
[[ "$(wc -l <"$FAKE_NPM_LOG")" -eq 2 ]]

# A failed refresh leaves the last usable tree in place.
printf '%s\n' '{"name":"fixture","lockfileVersion":3,"packages":{"failed":{}}}' \
  >"$tauri_app_dir/package-lock.json"
if FAKE_NPM_FAIL=1 install_node_dependencies; then
  echo "Expected the simulated npm failure to fail setup." >&2
  exit 1
fi
[[ "$(<"$tauri_app_dir/node_modules/fixture.txt")" == installed ]]

# A process killed between the two directory renames is recovered on restart.
expected="$(node_dependency_fingerprint)"
printf '%s\n' "$expected" >"$tauri_app_dir/node_modules/$node_dependency_stamp_name"
mv -- "$tauri_app_dir/node_modules" "$tauri_app_dir/.comms-node-modules-backup"
mkdir "$tauri_app_dir/.comms-node-install"
printf '%s\n' 999999999 >"$tauri_app_dir/.comms-node-install/owner.pid"
install_node_dependencies
[[ -d "$tauri_app_dir/node_modules" ]]
[[ ! -e "$tauri_app_dir/.comms-node-install" ]]
[[ ! -e "$tauri_app_dir/.comms-node-modules-backup" ]]

# Rejected recovery must stop even if the current dependency tree matches.
ln -s "$test_root" "$tauri_app_dir/.comms-node-install"
if install_node_dependencies >/dev/null 2>&1; then
  echo "Setup ignored an unsafe dependency recovery path." >&2
  exit 1
fi
[[ -L "$tauri_app_dir/.comms-node-install" ]]
unlink "$tauri_app_dir/.comms-node-install"

# Missing fingerprint inputs must not trigger a refresh or replace usable files.
previous_installs="$(wc -l <"$FAKE_NPM_LOG")"
mv -- "$tauri_app_dir/package-lock.json" "$test_root/saved-package-lock.json"
if install_node_dependencies >/dev/null 2>&1; then
  echo "Setup accepted an incomplete dependency fingerprint." >&2
  exit 1
fi
[[ "$(wc -l <"$FAKE_NPM_LOG")" == "$previous_installs" ]]
[[ "$(<"$tauri_app_dir/node_modules/fixture.txt")" == installed ]]
mv -- "$test_root/saved-package-lock.json" "$tauri_app_dir/package-lock.json"

echo "npm dependency setup recovery tests passed."
