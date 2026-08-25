#!/usr/bin/env bash

set -euo pipefail

version_at_least() {
  local actual="$1" required="$2"
  [[ "$(printf '%s\n%s\n' "$required" "$actual" | sort -V | head -n 1)" == "$required" ]]
}

# The runner uses Bash 4.4+ features (`mapfile -d`) and GNU command options
# (`find -printf`, `realpath -m`, `readlink -f`, and `sort -V`). Assert these
# requirements before discovery starts so unsupported hosts fail clearly.
require_bash_version() {
  local required="4.4" major minor
  if [[ -z "${BASH_VERSINFO[0]:-}" ]]; then
    echo "This script requires bash >= $required." >&2
    exit 2
  fi
  major="${BASH_VERSINFO[0]}"
  minor="${BASH_VERSINFO[1]}"
  if ((major < 4 || major == 4 && minor < 4)); then
    echo "This script requires bash >= $required (running ${BASH_VERSINFO[0]}.${BASH_VERSINFO[1]})." >&2
    echo "On macOS install Bash with Homebrew and invoke the Homebrew bash binary explicitly." >&2
    exit 2
  fi
}
require_bash_version

require_gnu_runner_tools() {
  local failed=0
  command -v find >/dev/null 2>&1 \
    && find . -maxdepth 0 -printf '' >/dev/null 2>&1 \
    || failed=1
  command -v realpath >/dev/null 2>&1 \
    && realpath -m -- . >/dev/null 2>&1 \
    || failed=1
  command -v readlink >/dev/null 2>&1 \
    && readlink -f -- . >/dev/null 2>&1 \
    || failed=1
  command -v sort >/dev/null 2>&1 \
    && sort -V </dev/null >/dev/null 2>&1 \
    || failed=1
  command -v rg >/dev/null 2>&1 || failed=1
  if [[ $failed -ne 0 ]]; then
    echo "This script requires GNU coreutils, GNU findutils, and ripgrep on PATH." >&2
    echo "On macOS install coreutils, findutils, and ripgrep with Homebrew." >&2
    echo "Put the GNU coreutils and findutils gnubin directories on PATH." >&2
    exit 2
  fi
}
require_gnu_runner_tools

android_build_tools_are_complete() {
  local build_tools_dir="$1" tool
  for tool in aapt2 apksigner d8 zipalign; do
    [[ -x "$build_tools_dir/$tool" ]] || return 1
  done
}

android_jdk_is_supported() {
  local version="$1"
  [[ "$version" =~ ^[0-9]+$ ]] \
    && version_at_least "$version" "$minimum_android_jdk" \
    && version_at_least "$maximum_android_jdk" "$version"
}

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly repo_root
# shellcheck source=scripts/run/environment.sh
source "$repo_root/scripts/run/environment.sh"
# shellcheck source=scripts/run/node-dependencies.sh
source "$repo_root/scripts/run/node-dependencies.sh"
# shellcheck source=scripts/run/native-desktop.sh
source "$repo_root/scripts/run/native-desktop.sh"
# shellcheck source=scripts/run/desktop.sh
source "$repo_root/scripts/run/desktop.sh"
readonly tauri_app_dir="$repo_root/apps/client"
readonly tauri_src_dir="$tauri_app_dir/src-tauri"
readonly android_package="${COMMS_APP_ANDROID_PACKAGE:-app.securecomms.client}"
readonly android_activity="${COMMS_APP_ANDROID_ACTIVITY:-$android_package.MainActivity}"
readonly android_apk_root="$tauri_src_dir/gen/android/app/build/outputs/apk"
readonly tauri_icon_source="${COMMS_APP_TAURI_ICON:-../../app-icon.png}"
readonly minimum_android_build_tools="36.0.0"
readonly minimum_android_jdk="17"
readonly maximum_android_jdk="23"
readonly android_min_sdk="24"
readonly -a android_rust_targets=(
  aarch64-linux-android
  armv7-linux-androideabi
  i686-linux-android
  x86_64-linux-android
)
readonly -a android_ndk_linkers=(
  "aarch64-linux-android${android_min_sdk}-clang"
  "armv7a-linux-androideabi${android_min_sdk}-clang"
  "i686-linux-android${android_min_sdk}-clang"
  "x86_64-linux-android${android_min_sdk}-clang"
)
readonly -a android_build_paths=(
  "$tauri_src_dir/gen/android"/{.gradle,.kotlin,.cxx,.externalNativeBuild,captures,build}
  "$tauri_src_dir/gen/android/app/build"
  "$tauri_src_dir/gen/android/buildSrc"/{.gradle,.kotlin,build}
)
readonly -a tauri_android_generated_paths=(
  "$tauri_src_dir/gen/android/tauri.settings.gradle"
  "$tauri_src_dir/gen/android/app/tauri.build.gradle.kts"
  "$tauri_src_dir/gen/android/app/tauri.properties"
  "$tauri_src_dir/gen/android/app/proguard-tauri.pro"
  "$tauri_src_dir/gen/android/app/src/main/assets/tauri.conf.json"
  "$tauri_src_dir/gen/android/app/src/main/assets/_up_"
  "$tauri_src_dir/gen/android/app/src/main/java/app/securecomms/client/generated"
  "$tauri_src_dir/gen/android/app/src/main/jniLibs"
  "$tauri_src_dir/gen/schemas"
)
selected_android_device_serial=""
built_android_apk=""
# shellcheck source=scripts/run/android-host.sh
source "$repo_root/scripts/run/android-host.sh"
# shellcheck source=scripts/run/workflow.sh
source "$repo_root/scripts/run/workflow.sh"
# shellcheck source=scripts/run/cache.sh
source "$repo_root/scripts/run/cache.sh"

find_ndk_linker() {
  local linker_name="$1" ndk_dir="${2:-${NDK_HOME:-}}"
  [[ -n "$ndk_dir" && -d "$ndk_dir/toolchains/llvm/prebuilt" ]] || return 1
  find "$ndk_dir/toolchains/llvm/prebuilt" -mindepth 3 -maxdepth 3 \
    -xtype f -path "*/bin/$linker_name" -perm -u+x -print -quit 2>/dev/null
}

android_ndk_is_complete() {
  local ndk_dir="$1" linker
  [[ -r "$ndk_dir/source.properties" ]] || return 1
  for linker in "${android_ndk_linkers[@]}"; do
    [[ -n "$(find_ndk_linker "$linker" "$ndk_dir")" ]] || return 1
  done
}

android_target_for_abi() {
  case "$1" in
    arm64-v8a) printf '%s\n' aarch64 ;;
    armeabi-v7a | armeabi) printf '%s\n' armv7 ;;
    x86) printf '%s\n' i686 ;;
    x86_64) printf '%s\n' x86_64 ;;
    *) return 1 ;;
  esac
}

# Host executables come from PATH. Android setup installs the pinned Rust
# toolchain into the repository cache and never changes the caller's shell.
export RUSTUP_AUTO_INSTALL=0
configured_java_home="${COMMS_APP_JAVA_HOME:-}"
inherited_java_home="${JAVA_HOME:-}"
inherited_android_home="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
inherited_ndk_home="${ANDROID_NDK_HOME:-${NDK_HOME:-}}"
configured_android_home="${COMMS_APP_ANDROID_HOME:-$inherited_android_home}"
configured_ndk_home="${COMMS_APP_NDK_HOME:-$inherited_ndk_home}"
configured_android_build_tools="${COMMS_APP_ANDROID_BUILD_TOOLS_VERSION:-}"
java_home_source="unresolved"
android_home_source="unresolved"
ndk_home_source="unresolved"
android_build_tools_source="unresolved"
detected_java_home=""
if command -v java >/dev/null 2>&1; then
  detected_java_bin="$(readlink -f -- "$(command -v java)")"
  detected_java_home="$(dirname "$(dirname "$detected_java_bin")")"
fi
unset JAVA_HOME
if [[ -n "$configured_java_home" ]]; then
  activate_android_java_home "$configured_java_home" "COMMS_APP_JAVA_HOME"
else
  for java_home_candidate in \
    /usr/lib/jvm/java-17-openjdk \
    /usr/lib/jvm/java-17-openjdk-amd64 \
    /usr/lib/jvm/temurin-17-jdk \
    /Library/Java/JavaVirtualMachines/temurin-17.jdk/Contents/Home \
    "$inherited_java_home" \
    "$detected_java_home" \
    /usr/lib/jvm/java-21-openjdk \
    /usr/lib/jvm/temurin-21-jdk \
    /usr/lib/jvm/default; do
    if [[ -n "$java_home_candidate" ]] \
      && java_home_is_android_compatible "$java_home_candidate"; then
      activate_android_java_home "$java_home_candidate" "compatible system installation"
      break
    fi
  done
fi
if [[ -z "${JAVA_HOME:-}" ]]; then
  for java_home_candidate in "$inherited_java_home" "$detected_java_home"; do
    if [[ -n "$java_home_candidate" && -x "$java_home_candidate/bin/java" ]]; then
      activate_android_java_home "$java_home_candidate" "unsupported host fallback"
      break
    fi
  done
fi

if [[ -z "$configured_android_home" || ! -d "$configured_android_home" ]]; then
  for android_home_candidate in \
    "$HOME/Android/Sdk" \
    "$HOME/Android/sdk" \
    "$HOME/android-sdk" \
    /opt/android-sdk \
    /usr/lib/android-sdk \
    /usr/local/lib/android/sdk; do
    if [[ -d "$android_home_candidate" ]]; then
      configured_android_home="$android_home_candidate"
      android_home_source="standard host location"
      break
    fi
  done
fi
if [[ -n "$configured_android_home" && -d "$configured_android_home" ]]; then
  if [[ "$android_home_source" == "unresolved" ]]; then
    android_home_source="configured environment"
  fi
  export ANDROID_HOME="$configured_android_home"
  export ANDROID_SDK_ROOT="$ANDROID_HOME"
  detected_cmdline_tools_bin=""
  if [[ -x "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" ]]; then
    detected_cmdline_tools_bin="$ANDROID_HOME/cmdline-tools/latest/bin"
  elif [[ -d "$ANDROID_HOME/cmdline-tools" ]]; then
    detected_sdkmanager="$(find "$ANDROID_HOME/cmdline-tools" -mindepth 2 -maxdepth 4 \
      -xtype f -path '*/bin/sdkmanager' -perm -u+x -print 2>/dev/null | sort -V | tail -n 1)"
    if [[ -n "$detected_sdkmanager" ]]; then
      detected_cmdline_tools_bin="$(dirname "$detected_sdkmanager")"
    fi
  fi
  if [[ -n "$detected_cmdline_tools_bin" ]]; then
    prepend_trusted_tool_dir "$detected_cmdline_tools_bin" "Android command-line tools"
  fi
  prepend_trusted_tool_dir "$ANDROID_HOME/platform-tools" "Android platform-tools"
fi

android_build_tools_version=""
if [[ -n "${ANDROID_HOME:-}" && -d "$ANDROID_HOME/build-tools" ]]; then
  if [[ -n "$configured_android_build_tools" &&
    "$configured_android_build_tools" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] \
    && android_build_tools_are_complete "$ANDROID_HOME/build-tools/$configured_android_build_tools" \
    && version_at_least "$configured_android_build_tools" "$minimum_android_build_tools"; then
    android_build_tools_version="$configured_android_build_tools"
    android_build_tools_source="configured environment"
  else
    while IFS= read -r build_tools_candidate; do
      if [[ "$build_tools_candidate" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] \
        && android_build_tools_are_complete "$ANDROID_HOME/build-tools/$build_tools_candidate" \
        && version_at_least "$build_tools_candidate" "$minimum_android_build_tools"; then
        android_build_tools_version="$build_tools_candidate"
        android_build_tools_source="newest compatible installed version"
        break
      fi
    done < <(find "$ANDROID_HOME/build-tools" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' 2>/dev/null | sort -Vr)
  fi
fi
if [[ -n "$android_build_tools_version" ]]; then
  export COMMS_APP_ANDROID_BUILD_TOOLS_VERSION="$android_build_tools_version"
fi

detected_side_by_side_ndk=""
if [[ -n "${ANDROID_HOME:-}" && -d "$ANDROID_HOME/ndk" ]]; then
  while IFS= read -r detected_ndk_home; do
    if android_ndk_is_complete "$detected_ndk_home"; then
      detected_side_by_side_ndk="$detected_ndk_home"
      break
    fi
  done < <(find "$ANDROID_HOME/ndk" -mindepth 1 -maxdepth 1 -type d -print 2>/dev/null | sort -Vr)
fi
for ndk_home_candidate in \
  "$configured_ndk_home" \
  "$detected_side_by_side_ndk" \
  /opt/android-ndk \
  /usr/lib/android-ndk; do
  if [[ -n "$ndk_home_candidate" && -d "$ndk_home_candidate" ]]; then
    export NDK_HOME="$ndk_home_candidate"
    export ANDROID_NDK_HOME="$NDK_HOME"
    if [[ -n "$configured_ndk_home" && "$ndk_home_candidate" == "$configured_ndk_home" ]]; then
      ndk_home_source="configured environment"
    elif [[ "$ndk_home_candidate" == "$detected_side_by_side_ndk" ]]; then
      ndk_home_source="Android SDK side-by-side NDK"
    else
      ndk_home_source="standard system location"
    fi
    break
  fi
done

cmd="${1:-__desktop}"
if [[ $# -gt 0 ]]; then
  shift
fi
report_only=false
case "$cmd" in
  android-host-report | help | --help | -h) report_only=true ;;
esac

readonly default_project_cache_root="$repo_root/.cache"
project_cache_root="$(resolve_runner_path "${COMMS_APP_CACHE_ROOT:-$default_project_cache_root}")"
readonly project_cache_root
if [[ -n "${XDG_STATE_HOME:-}" ]]; then
  default_state_root="${XDG_STATE_HOME%/}/comms-app/profiles"
else
  default_state_root="$project_cache_root/state"
fi
readonly default_state_root
readonly caller_cargo_home="${CARGO_HOME:-<unset>}"
readonly caller_gradle_user_home="${GRADLE_USER_HOME:-<unset>}"
readonly caller_npm_cache="${npm_config_cache:-<unset>}"
readonly caller_android_user_home="${ANDROID_USER_HOME:-<unset>}"
readonly caller_rustup_home="${RUSTUP_HOME:-<unset>}"
CARGO_HOME="$(resolve_runner_path "${COMMS_APP_CARGO_HOME:-$project_cache_root/cargo-home}")"
GRADLE_USER_HOME="$(resolve_runner_path "${COMMS_APP_GRADLE_USER_HOME:-$project_cache_root/gradle-home}")"
npm_config_cache="$(resolve_runner_path "${COMMS_APP_NPM_CACHE:-$project_cache_root/npm-cache}")"
ANDROID_USER_HOME="$(resolve_runner_path "${COMMS_APP_ANDROID_USER_HOME:-$project_cache_root/android-user}")"
export CARGO_HOME GRADLE_USER_HOME npm_config_cache ANDROID_USER_HOME
RUSTUP_HOME="$(resolve_runner_path "${COMMS_APP_RUSTUP_HOME:-$project_cache_root/rustup-home}")"
export RUSTUP_HOME
if [[ "$report_only" == false ]]; then
  mkdir -p "$project_cache_root" "$CARGO_HOME/bin" "$GRADLE_USER_HOME" \
    "$npm_config_cache" "$ANDROID_USER_HOME"
  mkdir -p "$RUSTUP_HOME"
  if [[ "$project_cache_root" == "$default_project_cache_root" ]]; then
    ensure_cache_ignore_guard "$project_cache_root"
  fi
fi
prepend_trusted_tool_dir "$CARGO_HOME/bin" "Cargo bin"
comms_state_root="$(resolve_runner_path "${COMMS_APP_STATE_ROOT:-$default_state_root}")"
readonly comms_state_root
comms_runtime_root="$(resolve_runner_path "${COMMS_APP_RUNTIME_ROOT:-$project_cache_root/runtime}")"
readonly comms_runtime_root
gradle_project_cache="$(resolve_runner_path "${COMMS_APP_GRADLE_PROJECT_CACHE:-$project_cache_root/gradle-project}")"
readonly gradle_project_cache
CARGO_TARGET_DIR="$(resolve_runner_path "${COMMS_APP_CARGO_TARGET_DIR:-$project_cache_root/target}")"
export CARGO_TARGET_DIR
readonly host_cargo_home="$CARGO_HOME"
readonly host_gradle_home="$GRADLE_USER_HOME"
readonly host_npm_cache="$npm_config_cache"
readonly host_android_user_home="$ANDROID_USER_HOME"
# AGP rejects multiple Android preference variables when they resolve to
# different directories. ANDROID_SDK_HOME is deprecated and means the parent
# of a legacy .android directory, so keep the unambiguous modern variable only.
unset ANDROID_SDK_HOME
if [[ "$report_only" == false ]]; then
  mkdir -p "$gradle_project_cache"
fi

cd "$repo_root"

show_help() {
  cat <<'EOF_HELP'
Comms App runner

Usage:
  ./run.sh                            Set up, build, and launch the desktop app
  ./run.sh two                        Launch two isolated browser peers
  ./run.sh android [options]          Clean, build, install, clear data, and launch Android

Additional options:
  ./run.sh setup                      Prepare desktop dependencies without launching
  ./run.sh cache [status|clean|prune] [DAYS]
                                         Inspect or remove rebuildable output
  ./run.sh install-deps                Install exact frontend dependencies from the lockfile
  ./run.sh verify                      Run backend and frontend checks and tests
  ./run.sh audit                       Check locked Rust and npm dependencies for advisories
  ./run.sh clean-node-cache            Remove this project's node_modules
  ./run.sh clean-cache                 Remove generated output and reinstall npm dependencies
  ./run.sh clear-runtime-cache         Remove local app state, files, and diagnostics
  ./run.sh generate-icons              Explicitly regenerate tracked Tauri icon assets
  ./run.sh desktop-doctor              Verify the Rust/browser desktop toolchain
  ./run.sh desktop-check               Compile-check the desktop Rust backend
  ./run.sh android-setup [--no-sudo]   Install/check Android requirements with local caches
  ./run.sh android-reset-local         Remove Android tool/download caches from this checkout
  ./run.sh android-project-check       Verify the tracked Tauri Android project
  ./run.sh android-host-report         Print safe, paste-ready host environment diagnostics
  ./run.sh android-install-targets     Install Android targets into the runner's Rust toolchain
  ./run.sh android-doctor              Verify the host Android build toolchain
  ./run.sh android-gradle-check        Resolve and compile the Android Gradle build bridge
  ./run.sh android-apk [--clean]       Build a (clean) debug APK without installing it
  ./run.sh android-clear-data          Clear all installed Android app data
  ./run.sh android-signed-apk          Validate signing credentials and build a signed release APK
  ./run.sh help | -h | --help          Show this help

The runner requires Bash >= 4.4, GNU coreutils, and GNU findutils. macOS users
need Homebrew Bash plus coreutils/findutils with their gnubin directories on
PATH.

Tool discovery:

  The runner auto-detects Node, Rust, the JDK, the Android SDK/NDK, and adb
  from PATH plus conventional install locations. Override discovery with:

    COMMS_APP_JAVA_HOME                    JDK 17 installation (Gradle launcher)
    COMMS_APP_ANDROID_HOME                 Android SDK installation
    COMMS_APP_NDK_HOME                     Android NDK installation
    COMMS_APP_ANDROID_BUILD_TOOLS_VERSION  Build-Tools version
    COMMS_APP_ANDROID_SERIAL/ANDROID_SERIAL  adb device serial
    ADB, APKSIGNER, SDKMANAGER             explicit tool paths

Project cache and state locations (override for non-default layouts; cleanup
refuses filesystem roots, protected system trees, $HOME/the repo root, and
ancestors of $HOME/the repo root while allowing app-specific descendants):

    COMMS_APP_STATE_ROOT                   native per-instance state root
    COMMS_APP_RUNTIME_ROOT                 native runtime cache root
    COMMS_APP_CACHE_ROOT                   root for all default caches/state
    COMMS_APP_CARGO_HOME                   Cargo download/cache directory
    COMMS_APP_CARGO_TARGET_DIR             Rust target directory
    COMMS_APP_RUSTUP_HOME                  Android Rust toolchain directory
    COMMS_APP_GRADLE_USER_HOME             Gradle download/cache directory
    COMMS_APP_GRADLE_PROJECT_CACHE         Gradle project cache
    COMMS_APP_NPM_CACHE                    npm download/cache directory
    COMMS_APP_ANDROID_USER_HOME            Android preferences/adb key directory
    COMMS_APP_TAURI_ICON                   source PNG for icon regeneration
    COMMS_APP_ANDROID_PACKAGE              Android package name
    COMMS_APP_ANDROID_ACTIVITY             launcher activity qualified name
    COMMS_APP_ANDROID_MIN_FREE_MIB          Android build free-space floor (default 4096)

Android release signing (read from the environment; never passed on the
command line and never echoed):

    COMMS_APP_ANDROID_KEYSTORE             keystore path
    COMMS_APP_ANDROID_STORE_PASSWORD       keystore password
    COMMS_APP_ANDROID_KEY_ALIAS            signing key alias
    COMMS_APP_ANDROID_KEY_PASSWORD         signing key password

  android-signed-apk verifies the keystore, derives the SHA-256 fingerprint of
  the configured alias, and confirms the produced APK was signed by that exact
  key (not merely validly signed by any key).

Other:
    COMMS_APP_LOG_FILTER                   override the tracing-subscriber filter
    COMMS_APP_NATIVE_PROFILE               desktop cargo profile: debug (default) or release
Relative path overrides are resolved from the repository root, so commands are
independent of the caller's working directory. Environment changes are scoped
to this run.sh child process. The caller's
JAVA_HOME, Cargo, Rustup, Gradle, npm, and Android variables are restored
automatically when the command exits; shell startup files are never edited.
EOF_HELP
}

invoke_tauri_cli() {
  if [[ -x "$tauri_app_dir/node_modules/.bin/tauri" ]]; then
    (cd "$tauri_app_dir" && ./node_modules/.bin/tauri "$@")
    return
  fi
  cat >&2 <<'EOF_TAURI'
The locked project Tauri CLI is not available.

Run:
  cd apps/client && npm ci
EOF_TAURI
  return 127
}

generate_tauri_icons() {
  if [[ ! -f "$tauri_app_dir/$tauri_icon_source" ]]; then
    echo "Tauri icon source not found: $tauri_icon_source" >&2
    return 1
  fi
  invoke_tauri_cli icon "$tauri_icon_source" && remove_cache_paths "$tauri_src_dir/icons/ios"
}

find_adb() {
  if [[ -n "${ADB:-}" ]]; then
    if [[ -x "$ADB" ]]; then
      printf '%s\n' "$ADB"
      return
    fi
    return 1
  fi
  if command -v adb >/dev/null 2>&1; then
    command -v adb
    return
  fi
  if [[ -n "${ANDROID_HOME:-}" && -x "$ANDROID_HOME/platform-tools/adb" ]]; then
    printf '%s\n' "$ANDROID_HOME/platform-tools/adb"
    return
  fi
  if [[ -n "${ANDROID_SDK_ROOT:-}" && -x "$ANDROID_SDK_ROOT/platform-tools/adb" ]]; then
    printf '%s\n' "$ANDROID_SDK_ROOT/platform-tools/adb"
    return
  fi
  return 1
}

find_apksigner() {
  if [[ -n "${APKSIGNER:-}" && -x "$APKSIGNER" ]]; then
    printf '%s\n' "$APKSIGNER"
    return
  fi
  if command -v apksigner >/dev/null 2>&1; then
    command -v apksigner
    return
  fi
  local sdk_root="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
  if [[ -n "$sdk_root" && -n "${android_build_tools_version:-}" &&
    -x "$sdk_root/build-tools/$android_build_tools_version/apksigner" ]]; then
    printf '%s\n' "$sdk_root/build-tools/$android_build_tools_version/apksigner"
    return
  fi
  if [[ -n "$sdk_root" && -d "$sdk_root/build-tools" ]]; then
    find "$sdk_root/build-tools" -mindepth 2 -maxdepth 2 -xtype f -name apksigner -perm -u+x -print 2>/dev/null \
      | sort -V \
      | tail -n 1
  fi
}

find_sdkmanager() {
  if [[ -n "${SDKMANAGER:-}" && -x "$SDKMANAGER" ]]; then
    printf '%s\n' "$SDKMANAGER"
    return
  fi
  if command -v sdkmanager >/dev/null 2>&1; then
    command -v sdkmanager
    return
  fi
  local sdk_root="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
  if [[ -n "$sdk_root" && -d "$sdk_root/cmdline-tools" ]]; then
    find "$sdk_root/cmdline-tools" -mindepth 2 -maxdepth 4 \
      -xtype f -path '*/bin/sdkmanager' -perm -u+x -print 2>/dev/null \
      | sort -V \
      | tail -n 1
  fi
}

directory_versions() {
  local root="$1" versions
  if [[ ! -d "$root" ]]; then
    printf '%s\n' '<missing>'
    return
  fi
  versions="$(find "$root" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' 2>/dev/null \
    | sort -V \
    | paste -sd, -)"
  printf '%s\n' "${versions:-<none>}"
}

is_container_runtime() {
  [[ -n "${container:-}" || -f /run/.containerenv || -f /.dockerenv ]]
}

resolve_android_device() {
  local adb_bin="$1" devices_output requested_serial status
  local -a ready_serials=()
  requested_serial="${COMMS_APP_ANDROID_SERIAL:-${ANDROID_SERIAL:-}}"
  selected_android_device_serial=""

  if ! devices_output="$("$adb_bin" devices -l 2>&1)"; then
    echo "adb could not list connected devices:" >&2
    printf '%s\n' "$devices_output" >&2
    return 1
  fi
  mapfile -t ready_serials < <(awk 'NR > 1 && $2 == "device" { print $1 }' <<<"$devices_output")

  if [[ -n "$requested_serial" ]]; then
    status="$(awk -v serial="$requested_serial" 'NR > 1 && $1 == serial { print $2; exit }' \
      <<<"$devices_output")"
    if [[ "$status" != "device" ]]; then
      echo "Requested Android device '$requested_serial' is ${status:-not connected}." >&2
      return 1
    fi
    selected_android_device_serial="$requested_serial"
    return
  fi

  case "${#ready_serials[@]}" in
    1)
      selected_android_device_serial="${ready_serials[0]}"
      ;;
    0)
      echo "No authorized Android device is ready." >&2
      awk 'NR > 1 && NF { print "  " $0 }' <<<"$devices_output" >&2
      echo "Connect a device with USB debugging enabled and accept its authorization prompt." >&2
      return 1
      ;;
    *)
      echo "Multiple Android devices are ready:" >&2
      printf '  %s\n' "${ready_serials[@]}" >&2
      echo "Set COMMS_APP_ANDROID_SERIAL (or ANDROID_SERIAL) to select one." >&2
      return 1
      ;;
  esac
}

run_adb_for_device() {
  local adb_bin="$1"
  shift
  if [[ -z "$selected_android_device_serial" ]]; then
    echo "No Android device has been selected." >&2
    return 2
  fi
  "$adb_bin" -s "$selected_android_device_serial" "$@"
}

android_host_report() {
  local runtime_label="host" variable tool path_value java_version javac_version java_major=""
  local report_adb="" sdk_component_root="${ANDROID_HOME:-}" ndk_linker
  local all_ndk_linkers=true
  if is_container_runtime; then
    runtime_label="container"
  fi

  echo "=== BEGIN COMMS APP ANDROID HOST REPORT ==="
  echo "runtime=$runtime_label"
  echo "kernel=$(uname -srm)"
  if [[ -r /etc/os-release ]]; then
    awk -F= '/^(NAME|VERSION_ID)=/ { print "os_" tolower($1) "=" $2 }' /etc/os-release
  fi
  echo "repository=$repo_root"
  echo "java_home_source=$java_home_source"
  echo "android_home_source=$android_home_source"
  echo "ndk_home_source=$ndk_home_source"
  echo "android_build_tools_source=$android_build_tools_source"
  echo
  echo "[resolved environment]"
  for variable in \
    HOME ENV BASH_ENV COMMS_APP_JAVA_HOME JAVA_HOME ANDROID_HOME ANDROID_SDK_ROOT ANDROID_NDK_HOME NDK_HOME \
    COMMS_APP_ANDROID_BUILD_TOOLS_VERSION \
    RUSTUP_AUTO_INSTALL RUSTUP_HOME CARGO_HOME CARGO_TARGET_DIR CARGO_NET_OFFLINE \
    GRADLE_USER_HOME GRADLE_OPTS npm_config_cache npm_config_offline \
    ANDROID_USER_HOME ANDROID_SDK_HOME ANDROID_EMULATOR_HOME ANDROID_AVD_HOME; do
    if [[ -n "${!variable:-}" ]]; then
      printf '%s=%q\n' "$variable" "${!variable}"
    else
      printf '%s=%s\n' "$variable" '<unset>'
    fi
  done

  echo
  echo "[build storage]"
  echo "cargo_downloads=$host_cargo_home"
  echo "rustup_toolchains=${RUSTUP_HOME:-<host default>}"
  echo "gradle_downloads=$host_gradle_home"
  echo "npm_downloads=$host_npm_cache"
  echo "android_preferences=$host_android_user_home"
  echo "cargo_target=$CARGO_TARGET_DIR"
  echo "gradle_project=$gradle_project_cache"
  echo "dependency_cache_policy=runner-managed; online resolution allowed"
  echo "caller_CARGO_HOME=$caller_cargo_home"
  echo "caller_RUSTUP_HOME=$caller_rustup_home"
  echo "caller_GRADLE_USER_HOME=$caller_gradle_user_home"
  echo "caller_npm_config_cache=$caller_npm_cache"
  echo "caller_ANDROID_USER_HOME=$caller_android_user_home"
  echo "caller_JAVA_HOME=${inherited_java_home:-<unset>}"
  echo "caller_ANDROID_HOME=${inherited_android_home:-<unset>}"
  echo "caller_NDK_HOME=${inherited_ndk_home:-<unset>}"
  echo "environment_restore=automatic_on_runner_exit"

  echo
  echo "[tool paths]"
  for tool in sh bash git java javac keytool adb sdkmanager apksigner rustup rustc cargo node npm; do
    case "$tool" in
      adb)
        path_value="$(find_adb 2>/dev/null || true)"
        ;;
      sdkmanager)
        path_value="$(find_sdkmanager 2>/dev/null || true)"
        ;;
      apksigner)
        path_value="$(find_apksigner 2>/dev/null || true)"
        ;;
      *)
        path_value="$(command -v "$tool" 2>/dev/null || true)"
        ;;
    esac
    if [[ -n "$path_value" ]]; then
      printf '%s=%s\n' "$tool" "$path_value"
    else
      printf '%s=%s\n' "$tool" '<missing>'
    fi
  done

  echo
  echo "[versions]"
  if command -v java >/dev/null 2>&1; then
    java_version="$(java -version 2>&1 | sed -n '1p' || true)"
    echo "java=$java_version"
    java_major="$(java -XshowSettings:properties -version 2>&1 \
      | awk -F'= ' '/java.specification.version/ { print $2; exit }' || true)"
    echo "java_specification=${java_major:-<unknown>}"
  else
    echo "java=<missing>"
  fi
  if command -v javac >/dev/null 2>&1; then
    javac_version="$(javac -version 2>&1 || true)"
    echo "javac=$javac_version"
  else
    echo "javac=<missing>"
  fi
  report_adb="$(find_adb 2>/dev/null || true)"
  [[ -n "$report_adb" ]] && "$report_adb" version 2>&1 | sed 's/^/adb: /' || true
  command -v rustc >/dev/null 2>&1 && rustc --version || true
  command -v cargo >/dev/null 2>&1 && cargo --version || true
  if command -v rustup >/dev/null 2>&1; then
    echo "rustup_active=$(rustup show active-toolchain 2>/dev/null || echo '<unavailable>')"
    echo "rust_targets:"
    rustup target list --installed 2>/dev/null | sed 's/^/  /' || true
  fi

  echo
  echo "[Android SDK components]"
  if [[ -n "$sdk_component_root" ]]; then
    echo "platforms=$(directory_versions "$sdk_component_root/platforms")"
    echo "build_tools=$(directory_versions "$sdk_component_root/build-tools")"
    echo "side_by_side_ndks=$(directory_versions "$sdk_component_root/ndk")"
  else
    echo "platforms=<missing>"
    echo "build_tools=<missing>"
    echo "side_by_side_ndks=<missing>"
  fi
  if [[ -x "$tauri_src_dir/gen/android/gradlew" ]]; then
    echo "gradle_wrapper=$tauri_src_dir/gen/android/gradlew (present; not executed)"
  else
    echo "gradle_wrapper=<missing>"
  fi

  echo
  echo "[requirement checks]"
  if [[ -n "${JAVA_HOME:-}" && -x "$JAVA_HOME/bin/java" && -x "$JAVA_HOME/bin/javac" &&
    -n "$java_major" ]] && android_jdk_is_supported "$java_major"; then
    echo "jdk=ok:$java_major"
  else
    echo "jdk=missing_or_unsupported:${java_major:-unknown} (requires=$minimum_android_jdk-$maximum_android_jdk)"
  fi
  if [[ -n "${ANDROID_HOME:-}" && -d "$ANDROID_HOME" ]]; then
    echo "android_sdk=ok"
  else
    echo "android_sdk=missing"
  fi
  [[ -n "${ANDROID_HOME:-}" && -d "$ANDROID_HOME/platforms/android-36" ]] \
    && echo "platform_android_36=ok" || echo "platform_android_36=missing"
  if [[ -n "$android_build_tools_version" ]]; then
    echo "build_tools_36_or_newer=ok:$android_build_tools_version"
  else
    echo "build_tools_36_or_newer=missing"
  fi
  [[ -n "$(find_sdkmanager 2>/dev/null || true)" ]] \
    && echo "command_line_tools=ok" || echo "command_line_tools=optional_missing"
  [[ -n "$(find_adb 2>/dev/null || true)" ]] \
    && echo "platform_tools_adb=ok" || echo "platform_tools_adb=missing"
  if [[ -n "${NDK_HOME:-}" && -r "$NDK_HOME/source.properties" ]]; then
    echo "android_ndk=ok"
  else
    echo "android_ndk=missing"
  fi
  for ndk_linker in "${android_ndk_linkers[@]}"; do
    if [[ -z "$(find_ndk_linker "$ndk_linker" 2>/dev/null || true)" ]]; then
      all_ndk_linkers=false
      break
    fi
  done
  if [[ "$all_ndk_linkers" == true ]]; then
    echo "android_ndk_linkers=ok"
  else
    echo "android_ndk_linkers=missing"
  fi
  if check_rust_toolchain >/dev/null 2>&1; then
    echo "rust_toolchain=ok"
  else
    echo "rust_toolchain=missing_or_old"
  fi
  local installed_targets="" all_android_targets=true target
  if command -v rustup >/dev/null 2>&1; then
    installed_targets="$(rustup target list --installed 2>/dev/null || true)"
  fi
  for target in "${android_rust_targets[@]}"; do
    if ! grep -Fxq "$target" <<<"$installed_targets"; then
      all_android_targets=false
      break
    fi
  done
  if [[ "$all_android_targets" == true ]]; then
    echo "android_rust_targets=ok"
  else
    echo "android_rust_targets=missing"
  fi

  if command -v pacman >/dev/null 2>&1; then
    echo
    echo "[relevant Arch packages]"
    pacman -Q 2>/dev/null \
      | awk '$1 ~ /^(android|jdk|jre|java-runtime|rustup|rust|nodejs|npm)/ { print }' || true
  fi

  if is_container_runtime; then
    cat <<'EOF_REPORT_CONTAINER'

note=This report describes the container only. Run the same command from the
host checkout to report host-global installations; Podman does not expose the
host home directory or /opt toolchains unless they are explicitly mounted.
EOF_REPORT_CONTAINER
  fi
  echo "=== END COMMS APP ANDROID HOST REPORT ==="
}

android_project_check() {
  local failed=0
  local android_manifest="$tauri_src_dir/gen/android/app/src/main/AndroidManifest.xml"
  local android_activity_source="$tauri_src_dir/gen/android/app/src/main/java/app/securecomms/client/MainActivity.kt"
  local android_build_task="$tauri_src_dir/gen/android/buildSrc/src/main/java/app/securecomms/client/kotlin/BuildTask.kt"
  local android_rust_plugin="$tauri_src_dir/gen/android/buildSrc/src/main/java/app/securecomms/client/kotlin/RustPlugin.kt"
  local android_wrapper="$tauri_src_dir/gen/android/gradle/wrapper/gradle-wrapper.properties"
  local android_wrapper_jar="$tauri_src_dir/gen/android/gradle/wrapper/gradle-wrapper.jar"
  local android_gradle_properties="$tauri_src_dir/gen/android/gradle.properties"
  local android_root_build="$tauri_src_dir/gen/android/build.gradle.kts"
  local android_build_src_build="$tauri_src_dir/gen/android/buildSrc/build.gradle.kts"

  echo "Tauri Android project check"
  if [[ -x "$tauri_app_dir/node_modules/.bin/tauri" ]]; then
    invoke_tauri_cli --version
  else
    echo "Missing: Tauri CLI (run: cd apps/client && npm ci)" >&2
    failed=1
  fi

  if [[ -x "$tauri_src_dir/gen/android/gradlew" &&
    -f "$android_manifest" ]]; then
    echo "Android project: initialized"
  else
    echo "Missing: initialized Android project (run: cd apps/client && ./node_modules/.bin/tauri android init)" >&2
    failed=1
  fi

  if [[ -f "$android_manifest" ]] \
    && rg -q 'READ_EXTERNAL_STORAGE|WRITE_EXTERNAL_STORAGE|MANAGE_EXTERNAL_STORAGE' "$android_manifest"; then
    echo "Unsafe: Android manifest requests broad external-storage access" >&2
    failed=1
  else
    echo "Android storage permissions: directory-scoped"
  fi

  if [[ -f "$android_activity_source" ]] \
    && rg -q 'requestPermissions\(|ActivityCompat\.requestPermissions' "$android_activity_source"; then
    echo "Unsafe: Android activity requests runtime permissions at startup" >&2
    failed=1
  elif [[ -f "$android_activity_source" ]] \
    && rg -q 'OpenDocumentTree' "$android_activity_source"; then
    echo "Android runtime permissions: on-demand; storage picker: scoped"
  else
    echo "Missing: scoped Android directory picker" >&2
    failed=1
  fi

  if ! node "$repo_root/scripts/check-android-credential-context.mjs"; then
    failed=1
  fi

  if [[ -f "$android_build_task" ]] \
    && rg -q 'ExecOperations' "$android_build_task" \
    && rg -q 'ProjectLayout' "$android_build_task" \
    && rg -q 'node_modules/@tauri-apps/cli/tauri\.js' "$android_build_task" \
    && ! rg -q '"npm"|npm run' "$android_build_task" \
    && ! rg -q 'project\.exec' "$android_build_task"; then
    echo "Android Gradle build task: injected execution services and locked Tauri CLI"
  else
    echo "Incompatible: Android build task is not using the injected, locked Tauri CLI" >&2
    failed=1
  fi

  if [[ -f "$android_rust_plugin" ]] \
    && rg -q 'tasks\.register' "$android_rust_plugin" \
    && rg -q 'tasks\.named' "$android_rust_plugin" \
    && ! rg -q 'tasks\.maybeCreate|tasks\[' "$android_rust_plugin"; then
    echo "Android Rust Gradle plugin: lazy task registration"
  else
    echo "Incompatible: Android Rust Gradle plugin uses legacy eager task APIs" >&2
    failed=1
  fi

  if [[ -f "$android_wrapper" ]] \
    && [[ -f "$android_wrapper_jar" ]] \
    && rg -q 'gradle-8\.11\.1-bin\.zip' "$android_wrapper" \
    && rg -q '^distributionSha256Sum=f397b287023acdba1e9f6fc5ea72d22dd63669d59ed4a289a29b1a76eee151c6$' \
      "$android_wrapper" \
    && sha256sum "$android_wrapper_jar" \
    | rg -q '^497c8c2a7e5031f6aa847f88104aa80a93532ec32ee17bdb8d1d2f67a194a9c7  ' \
    && rg -q 'com\.android\.tools\.build:gradle:8\.9\.3' "$android_root_build" \
    && rg -q 'com\.android\.tools\.build:gradle:8\.9\.3' "$android_build_src_build"; then
    echo "Android Gradle toolchain: Gradle 8.11.1 / AGP 8.9.3 with wrapper checksum"
  else
    echo "Incompatible: Gradle or AGP pins are inconsistent" >&2
    failed=1
  fi

  if [[ -f "$android_gradle_properties" ]] \
    && ! rg -q '^android\.(builtInKotlin|newDsl)=' "$android_gradle_properties" \
    && rg -q 'org\.jetbrains\.kotlin\.android' \
      "$tauri_src_dir/gen/android/app/build.gradle.kts" \
    && rg -q 'org\.jetbrains\.kotlin:kotlin-gradle-plugin' "$android_root_build"; then
    echo "Android Kotlin compiler: standalone Kotlin Gradle plugin"
  else
    echo "Incompatible: Android Kotlin wiring does not match AGP 8" >&2
    failed=1
  fi

  if [[ -f "$tauri_src_dir/gen/android/app/build.gradle.kts" ]] \
    && rg -q 'androidx\.webkit:webkit:1\.16\.0' "$tauri_src_dir/gen/android/app/build.gradle.kts" \
    && rg -q 'androidx\.appcompat:appcompat:1\.7\.1' "$tauri_src_dir/gen/android/app/build.gradle.kts" \
    && rg -q 'androidx\.activity:activity-ktx:1\.13\.0' "$tauri_src_dir/gen/android/app/build.gradle.kts" \
    && rg -q 'com\.google\.android\.material:material:1\.14\.0' "$tauri_src_dir/gen/android/app/build.gradle.kts" \
    && rg -q 'androidx\.lifecycle:lifecycle-process:2\.11\.0' "$tauri_src_dir/gen/android/app/build.gradle.kts"; then
    echo "Android libraries: current stable pins"
  else
    echo "Incompatible: Android library pins are stale or inconsistent" >&2
    failed=1
  fi

  if [[ -f "$tauri_src_dir/gen/android/app/build.gradle.kts" ]] \
    && ! rg -q 'keepDebugSymbols|isJniDebuggable\s*=\s*true' \
      "$tauri_src_dir/gen/android/app/build.gradle.kts"; then
    echo "Android native packaging: debug symbols excluded from APKs"
  else
    echo "Bloated: Android APK configuration retains native debug symbols" >&2
    failed=1
  fi

  if [[ -f "$android_activity_source" ]] \
    && rg -q 'bindBackendOrigin' "$android_activity_source" \
    && rg -q 'isTrustedBootstrapOrigin\(sourceOrigin\)' "$android_activity_source" \
    && rg -q 'trusted == null \|\| originFromUri\(sourceOrigin\) != trusted' "$android_activity_source" \
    && rg -q '!isMainFrame' "$android_activity_source" \
    && rg -q 'uri\.path != "/bootstrap"' "$android_activity_source" \
    && rg -q 'runtime=tauri-android' "$android_activity_source" \
    && ! rg -q 'addJavascriptInterface|JavascriptInterface' "$android_activity_source" \
    && ! rg -q 'embedded_token' "$android_activity_source" \
    && rg -q 'android:dataExtractionRules="@xml/data_extraction_rules"' "$tauri_src_dir/gen/android/app/src/main/AndroidManifest.xml" \
    && rg -q '<device-transfer>' "$tauri_src_dir/gen/android/app/src/main/res/xml/data_extraction_rules.xml" \
    && rg -q 'WindowManager.LayoutParams.FLAG_SECURE' "$android_activity_source" \
    && rg -q 'ClipDescription.EXTRA_IS_SENSITIVE' "$android_activity_source" \
    && rg -q 'CLIPBOARD_CLEAR_DELAY_MS' "$android_activity_source"; then
    echo "Android privacy boundary: origin, backup, display, and clipboard hardened"
  else
    echo "Unsafe: Android bridge or privacy boundary is incomplete" >&2
    failed=1
  fi
  if [[ "$failed" -ne 0 ]]; then
    return 1
  fi
  echo "Tauri Android project: ready"
}

android_gradle_check() {
  local generated_settings="$tauri_src_dir/gen/android/tauri.settings.gradle"
  local generated_build="$tauri_src_dir/gen/android/app/tauri.build.gradle.kts"
  local created_settings=false created_build=false gradle_status=0
  if [[ $# -ne 0 ]]; then
    echo "Usage: ./run.sh android-gradle-check" >&2
    return 2
  fi
  if is_container_runtime; then
    echo "Refusing to run the host Android Gradle toolchain inside a container." >&2
    return 2
  fi
  android_doctor
  prepare_android_gradle_build || return
  if [[ ! -f "$generated_settings" ]]; then
    printf '%s\n' '// Temporary preflight placeholder; Tauri overwrites this for builds.' \
      >"$generated_settings"
    created_settings=true
  fi
  if [[ ! -f "$generated_build" ]]; then
    printf '%s\n' '// Temporary preflight placeholder; Tauri overwrites this for builds.' \
      >"$generated_build"
    created_build=true
  fi
  if "$tauri_src_dir/gen/android/gradlew" \
    --project-dir "$tauri_src_dir/gen/android" \
    :buildSrc:compileKotlin \
    :app:tasks \
    --group rust \
    --project-cache-dir "$gradle_project_cache" \
    --console=plain \
    --stacktrace \
    --warning-mode all; then
    :
  else
    gradle_status=$?
  fi
  if [[ "$created_settings" == true ]]; then
    rm -f -- "$generated_settings"
  fi
  if [[ "$created_build" == true ]]; then
    rm -f -- "$generated_build"
  fi
  if [[ "$gradle_status" -ne 0 ]]; then
    recover_failed_android_gradle_build || true
    return "$gradle_status"
  fi
  echo "Android buildSrc Kotlin compilation and Rust task registration: ready"
}

android_doctor() {
  if [[ $# -ne 0 ]]; then
    echo "Usage: ./run.sh android-doctor" >&2
    return 2
  fi
  local failed=0 installed_targets="" target runtime_label="host" missing_target_found=0 java_major=""
  local adb_path="" ndk_linker ndk_linker_path="" sdkmanager_path=""

  if ! android_project_check; then
    failed=1
  fi

  if is_container_runtime; then
    runtime_label="container"
  fi
  echo "Android build-toolchain check ($runtime_label runtime)"

  for tool in java javac keytool cargo rustc rustup node npm; do
    if command -v "$tool" >/dev/null 2>&1; then
      echo "$tool: $(command -v "$tool")"
    else
      echo "Missing: $tool" >&2
      failed=1
    fi
  done

  if [[ -n "${JAVA_HOME:-}" && -x "$JAVA_HOME/bin/java" ]]; then
    echo "JAVA_HOME: $JAVA_HOME ($java_home_source)"
  else
    echo "Missing: JAVA_HOME pointing to a JDK" >&2
    failed=1
  fi
  if command -v java >/dev/null 2>&1; then
    java_major="$(java -XshowSettings:properties -version 2>&1 \
      | awk -F'= ' '/java.specification.version/ { print $2; exit }' || true)"
    if [[ -n "$java_major" ]] && android_jdk_is_supported "$java_major"; then
      echo "Java specification version: $java_major"
    else
      echo "Java ${java_major:-unknown} is unsupported; Gradle 8.11.1 requires JDK $minimum_android_jdk through $maximum_android_jdk." >&2
      echo "Set COMMS_APP_JAVA_HOME to JDK 17 (on Arch: /usr/lib/jvm/java-17-openjdk)." >&2
      failed=1
    fi
  fi
  if check_rust_toolchain; then
    echo "Rust compiler: $(rustc --version)"
  else
    failed=1
  fi
  if check_node_toolchain; then
    echo "Node.js runtime: $(node --version)"
  else
    failed=1
  fi

  if [[ -n "${ANDROID_HOME:-}" && -d "$ANDROID_HOME" ]]; then
    echo "ANDROID_HOME: $ANDROID_HOME ($android_home_source)"
  else
    echo "Missing: ANDROID_HOME pointing to the Android SDK" >&2
    failed=1
  fi
  if [[ ! -e "$host_android_user_home" || -w "$host_android_user_home" ]]; then
    echo "Android preferences: $host_android_user_home (host default or environment)"
  else
    echo "Unwritable Android preferences directory: $host_android_user_home" >&2
    failed=1
  fi
  if [[ -n "${NDK_HOME:-}" && -d "$NDK_HOME" ]]; then
    echo "NDK_HOME: $NDK_HOME ($ndk_home_source)"
  else
    echo "Missing: NDK_HOME pointing to an installed Android NDK" >&2
    failed=1
  fi
  if sdkmanager_path="$(find_sdkmanager)" && [[ -n "$sdkmanager_path" ]]; then
    echo "sdkmanager: $sdkmanager_path"
  else
    echo "Optional: sdkmanager not found; use Android Studio's SDK Manager for package changes."
  fi
  if [[ -n "${ANDROID_HOME:-}" && -r "$ANDROID_HOME/platforms/android-36/android.jar" ]]; then
    echo "Android platform: android-36"
  else
    echo "Missing: Android SDK platform android-36" >&2
    failed=1
  fi
  if [[ -n "$android_build_tools_version" ]]; then
    echo "Android build-tools: $android_build_tools_version ($android_build_tools_source)"
  else
    echo "Missing: complete Android SDK build-tools $minimum_android_build_tools or newer" >&2
    if [[ -n "${ANDROID_HOME:-}" ]]; then
      echo "Installed build-tools: $(directory_versions "$ANDROID_HOME/build-tools")" >&2
    else
      echo "Installed build-tools: <missing Android SDK>" >&2
    fi
    echo "Use the host Android Studio SDK Manager; this runner will not download it." >&2
    failed=1
  fi
  if [[ -n "${NDK_HOME:-}" && -r "$NDK_HOME/source.properties" ]]; then
    echo "Android NDK metadata: $NDK_HOME/source.properties"
  else
    echo "Missing: Android NDK source.properties" >&2
    failed=1
  fi
  for ndk_linker in "${android_ndk_linkers[@]}"; do
    ndk_linker_path="$(find_ndk_linker "$ndk_linker" 2>/dev/null || true)"
    if [[ -n "$ndk_linker_path" ]]; then
      echo "Android NDK linker: $ndk_linker_path"
    else
      echo "Missing Android NDK linker: $ndk_linker" >&2
      failed=1
    fi
  done
  if adb_path="$(find_adb)"; then
    echo "adb: $adb_path"
  else
    echo "Missing: Android SDK platform-tools/adb" >&2
    failed=1
  fi

  if command -v rustup >/dev/null 2>&1; then
    installed_targets="$(rustup target list --installed)"
    for target in "${android_rust_targets[@]}"; do
      if grep -Fxq "$target" <<<"$installed_targets"; then
        echo "Rust target: $target"
      else
        echo "Missing Rust target: $target" >&2
        failed=1
        missing_target_found=1
      fi
    done
    if [[ "$missing_target_found" -ne 0 ]] && ! is_container_runtime; then
      echo "Install into this exact toolchain with: ./run.sh android-install-targets" >&2
    fi
  fi

  if [[ "$failed" -ne 0 ]]; then
    if is_container_runtime; then
      cat >&2 <<'EOF_ANDROID_HOST'
The host Android toolchain is not visible inside this container. This does not
mean the repository's Tauri Android platform is missing. Run android-doctor and
the primary android workflow from a host shell in this checkout. Containerized
Android builds
require the complete JDK, SDK/NDK, adb, rustup, and environment to be explicitly
provisioned or mounted into the container.
EOF_ANDROID_HOST
    else
      echo "The host Android build toolchain is incomplete; see the Android section in README.md." >&2
    fi
    return 1
  fi
  echo "Tauri Android host toolchain: ready"
}

latest_apk() {
  local profile="$1" apk_path=""
  apk_path="$(find "$android_apk_root" -type f \
    -name "*universal*${profile}*.apk" -printf '%T@ %p\n' 2>/dev/null \
    | sort -nr \
    | sed -n '1s/^[^ ]* //p')"
  if [[ -z "$apk_path" ]]; then
    apk_path="$(find "$android_apk_root" -type f \
      -name "*${profile}*.apk" -printf '%T@ %p\n' 2>/dev/null \
      | sort -nr \
      | sed -n '1s/^[^ ]* //p')"
  fi
  printf '%s\n' "$apk_path"
}

build_web() {
  (cd "$tauri_app_dir" && npm run build:web)
}

verify_project() {
  check_required_toolchains
  command -v shellcheck >/dev/null 2>&1 || {
    echo "Missing ShellCheck; install it before running the full verification." >&2
    return 127
  }
  command -v shfmt >/dev/null 2>&1 || {
    echo "Missing shfmt; install it before running the full verification." >&2
    return 127
  }
  cargo fmt --all -- --check
  cargo clippy --workspace --all-targets --locked -- -D warnings
  cargo test --workspace --locked
  (cd "$tauri_app_dir" && npm run verify)
  node scripts/check-source-size.mjs
  node scripts/check-schemas.mjs
  node scripts/check-runtime-network-policy.mjs
  node scripts/check-release-policy.mjs
  bash scripts/run/node-dependencies.test.sh
  bash scripts/run/cache.test.sh
  bash scripts/run/desktop.test.sh
  bash scripts/run/native-desktop.test.sh
  bash scripts/run/entrypoints.test.sh
  bash scripts/run/workflow.test.sh
  bash -n run.sh scripts/run/*.sh
  # Follow the declared sources from the entry point so helper contracts are
  # checked in the same variable and call context in which they execute.
  shellcheck -x run.sh
  shfmt -d -i 2 -ci -bn run.sh scripts/run/*.sh
  android_project_check
}

audit_project() {
  if ! cargo audit --version >/dev/null 2>&1; then
    echo "Missing cargo-audit; install it with 'cargo install cargo-audit --version 0.22.2 --locked'." >&2
    return 127
  fi
  cargo audit
  (cd "$tauri_app_dir" && npm audit --audit-level=high)
}

android_clear_data() {
  local adb_bin
  adb_bin="$(find_adb)" || {
    echo "adb not found. Install Android platform-tools or set ANDROID_HOME/ANDROID_SDK_ROOT." >&2
    return 127
  }
  if ! resolve_android_device "$adb_bin"; then
    return 1
  fi
  echo "Clearing all Android app data for $android_package on $selected_android_device_serial"
  run_adb_for_device "$adb_bin" shell pm clear "$android_package"
}

check_android_build_locks() {
  command -v flock >/dev/null 2>&1 || return 0
  [[ -d "$CARGO_TARGET_DIR" ]] || return 0

  local lock_file
  local -a lock_files=()
  mapfile -d '' -t lock_files < <(
    find "$CARGO_TARGET_DIR" -type f -name lock.android -print0 2>/dev/null
  )
  for lock_file in "${lock_files[@]}"; do
    if ! flock -n "$lock_file" true; then
      echo "Another Tauri Android build is still active and owns:" >&2
      echo "  $lock_file" >&2
      echo "Stop the earlier tauri/Gradle process before starting another build." >&2
      return 1
    fi
  done
}

require_android_build_space() {
  local required_mib="${COMMS_APP_ANDROID_MIN_FREE_MIB:-4096}"
  local path device available_kib available_mib
  local -a probes=(
    "$repo_root" "$project_cache_root" "$CARGO_TARGET_DIR"
    "$host_cargo_home" "$host_gradle_home" "$host_npm_cache"
  )
  local -a checked_devices=()
  if [[ ! "$required_mib" =~ ^[1-9][0-9]*$ ]] || ((required_mib > 1048576)); then
    echo "COMMS_APP_ANDROID_MIN_FREE_MIB must be a whole number from 1 through 1048576." >&2
    return 2
  fi
  for path in "${probes[@]}"; do
    [[ -e "$path" ]] || path="$(dirname "$path")"
    device="$(stat -c '%d' -- "$path")" || return 1
    if [[ " ${checked_devices[*]} " == *" $device "* ]]; then
      continue
    fi
    checked_devices+=("$device")
    available_kib="$(df -Pk -- "$path" | awk 'END { print $4 }')"
    if [[ ! "$available_kib" =~ ^[0-9]+$ ]]; then
      echo "Could not determine free disk space for Android build path: $path" >&2
      return 1
    fi
    available_mib=$((available_kib / 1024))
    if ((available_mib < required_mib)); then
      cat >&2 <<EOF_ANDROID_SPACE
Android build stopped before compilation: ${available_mib} MiB is free on the
filesystem containing $path, below the ${required_mib} MiB safety floor.
Inspect reclaimable output with './run.sh cache', then use
'./run.sh cache prune 30' or './run.sh cache clean' before retrying.
EOF_ANDROID_SPACE
      return 1
    fi
  done
}

stop_android_gradle_daemon() {
  local gradlew="$tauri_src_dir/gen/android/gradlew"
  [[ -x "$gradlew" ]] || return 0
  (cd "$tauri_src_dir/gen/android" && ./gradlew --stop --console=plain)
}

prepare_android_gradle_build() {
  [[ -d "$host_gradle_home/daemon" ]] || return 0
  echo "Stopping the runner-managed Gradle daemon so stale project locks cannot carry into this build."
  if ! stop_android_gradle_daemon; then
    echo "Gradle daemon shutdown failed; close any remaining Gradle process before retrying." >&2
    return 1
  fi
}

recover_failed_android_gradle_build() {
  echo "Resetting Gradle execution-history state after the failed Android build." >&2
  if ! stop_android_gradle_daemon; then
    echo "Warning: Gradle daemon shutdown did not complete; close any remaining Gradle process before retrying." >&2
  fi
  remove_cache_paths \
    "$tauri_src_dir/gen/android/.gradle" \
    "$tauri_src_dir/gen/android/buildSrc/.gradle" \
    "$gradle_project_cache"
}

run_android_tauri_build() {
  local build_status=0
  check_android_build_locks || return
  require_android_build_space || return
  prepare_android_gradle_build || return
  echo "Using runner-managed dependency stores:"
  echo "  Cargo:  $host_cargo_home"
  echo "  Gradle: $host_gradle_home"
  echo "  npm:    $host_npm_cache"
  echo "Generated build output: $project_cache_root"

  if CARGO_NET_OFFLINE=false \
    npm_config_offline=false \
    invoke_tauri_cli android build "$@"; then
    return 0
  else
    build_status=$?
  fi
  recover_failed_android_gradle_build || true
  return "$build_status"
}

build_debug_android_apk() {
  local clean_build="$1" apksigner_bin=""
  local rust_debug="${COMMS_APP_ANDROID_RUST_DEBUG:-0}"
  local rust_strip="${COMMS_APP_ANDROID_RUST_STRIP:-debuginfo}"
  shift
  built_android_apk=""
  android_doctor

  if [[ "$clean_build" == true ]]; then
    remove_cache_paths "${android_build_paths[@]}" "${tauri_android_generated_paths[@]}"
    echo "Removed prior Android build output for a clean rebuild."
  else
    remove_cache_paths "$android_apk_root"
  fi

  echo "Building debug Android APK..."
  echo "Rust native profile: debug=$rust_debug strip=$rust_strip"
  if ! CARGO_PROFILE_DEV_DEBUG="$rust_debug" \
    CARGO_PROFILE_DEV_STRIP="$rust_strip" \
    run_android_tauri_build --debug --apk --ci --verbose "$@"; then
    echo "Android APK build failed; no APK was generated or installed." >&2
    return 1
  fi

  built_android_apk="$(latest_apk debug)"
  if [[ -z "$built_android_apk" || ! -f "$built_android_apk" ]]; then
    echo "No debug APK found under $android_apk_root." >&2
    return 1
  fi
  apksigner_bin="$(find_apksigner 2>/dev/null || true)"
  if [[ -z "$apksigner_bin" || ! -x "$apksigner_bin" ]] \
    || ! "$apksigner_bin" verify "$built_android_apk"; then
    echo "Generated debug APK failed signature verification: $built_android_apk" >&2
    return 1
  fi
  echo "Debug APK generated: $built_android_apk"
  echo "Debug APK signature: verified"
}

android_apk() {
  local clean_build=false
  local -a tauri_args=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --clean)
        clean_build=true
        ;;
      *)
        tauri_args+=("$1")
        ;;
    esac
    shift
  done
  build_debug_android_apk "$clean_build" "${tauri_args[@]}"
  echo "APK-only build complete; no device installation was attempted."
  echo "For future clean build + install + launch runs, use: ./run.sh android"
}

android_device() {
  local clean_install=false clear_app_data=false allow_downgrade=false
  local installed_path="" adb_bin="" device_abi="" android_target=""
  local target_requested=false
  local -a tauri_args=() install_args=(-r)
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --clean)
        clean_install=true
        ;;
      --clear-app-data)
        clear_app_data=true
        ;;
      --allow-downgrade)
        allow_downgrade=true
        ;;
      *)
        tauri_args+=("$1")
        ;;
    esac
    shift
  done

  local tauri_arg
  for tauri_arg in "${tauri_args[@]}"; do
    case "$tauri_arg" in
      --target | -t | --target=* | -t=*)
        target_requested=true
        break
        ;;
    esac
  done
  adb_bin="$(find_adb 2>/dev/null || true)"
  if [[ -n "$adb_bin" ]] && resolve_android_device "$adb_bin"; then
    device_abi="$(run_adb_for_device "$adb_bin" shell getprop ro.product.cpu.abi | tr -d '\r')"
    android_target="$(android_target_for_abi "$device_abi" 2>/dev/null || true)"
    if [[ "$target_requested" == false && -n "$android_target" ]]; then
      tauri_args=(--target "$android_target" "${tauri_args[@]}")
      echo "Android device ABI: $device_abi; building only Tauri target $android_target"
    fi
  fi

  build_debug_android_apk "$clean_install" "${tauri_args[@]}"

  adb_bin="$(find_adb 2>/dev/null || true)"
  if [[ -z "$adb_bin" ]]; then
    echo "APK generated but adb is unavailable; installation skipped: $built_android_apk" >&2
    return 127
  fi
  if ! resolve_android_device "$adb_bin"; then
    echo "APK generated but no authorized device was selected; installation skipped:" >&2
    echo "  $built_android_apk" >&2
    return 1
  fi

  if [[ "$clean_install" == true ]]; then
    run_adb_for_device "$adb_bin" uninstall "$android_package" >/dev/null 2>&1 || true
  fi
  if [[ "$allow_downgrade" == true ]]; then
    install_args+=(-d)
  fi

  echo "Installing $built_android_apk on $selected_android_device_serial"
  if ! run_adb_for_device "$adb_bin" install "${install_args[@]}" "$built_android_apk"; then
    echo "Install failed. If Android reports INSTALL_FAILED_UPDATE_INCOMPATIBLE, rerun with --clean." >&2
    return 1
  fi
  if ! installed_path="$(run_adb_for_device "$adb_bin" shell pm path "$android_package")" \
    || ! grep -q '^package:' <<<"$installed_path"; then
    echo "adb reported success, but $android_package is not installed on the selected device." >&2
    return 1
  fi
  echo "APK installed: $installed_path"

  if [[ "$clear_app_data" == true ]]; then
    echo "Clearing all Android app data for $android_package"
    run_adb_for_device "$adb_bin" shell pm clear "$android_package"
  fi

  echo "Launching $android_package"
  run_adb_for_device "$adb_bin" shell am start \
    -a android.intent.action.MAIN \
    -c android.intent.category.LAUNCHER \
    -n "$android_package/$android_activity"
  echo "Android app installed and launched on $selected_android_device_serial"
}

android_signed_apk() {
  local required variable apk_path apksigner_bin signing_entry expected_fingerprint
  local signing_variables=(
    COMMS_APP_ANDROID_KEYSTORE
    COMMS_APP_ANDROID_STORE_PASSWORD
    COMMS_APP_ANDROID_KEY_ALIAS
    COMMS_APP_ANDROID_KEY_PASSWORD
  )
  for variable in "${signing_variables[@]}"; do
    if [[ -z "${!variable:-}" ]]; then
      echo "Missing required signing variable: $variable" >&2
      required=missing
    fi
  done
  if [[ -n "${required:-}" ]]; then
    return 2
  fi
  if [[ ! -f "$COMMS_APP_ANDROID_KEYSTORE" ]]; then
    echo "Android keystore not found: $COMMS_APP_ANDROID_KEYSTORE" >&2
    return 2
  fi
  if ! command -v keytool >/dev/null 2>&1; then
    echo "keytool not found. Install/select a JDK before building a signed APK." >&2
    return 127
  fi

  echo "Validating Android release signing credentials"
  if ! signing_entry="$(keytool \
    -J-Duser.language=en \
    -J-Duser.country=US \
    -list -v \
    -keystore "$COMMS_APP_ANDROID_KEYSTORE" \
    -storepass:env COMMS_APP_ANDROID_STORE_PASSWORD \
    -alias "$COMMS_APP_ANDROID_KEY_ALIAS" \
    2>/dev/null)"; then
    cat >&2 <<EOF_SIGNING_STORE
Could not open the Android keystore or find alias '$COMMS_APP_ANDROID_KEY_ALIAS'.
Check COMMS_APP_ANDROID_KEYSTORE, COMMS_APP_ANDROID_STORE_PASSWORD, and
COMMS_APP_ANDROID_KEY_ALIAS. The APK build was not started.
EOF_SIGNING_STORE
    return 2
  fi
  if ! grep -Fq 'Entry type: PrivateKeyEntry' <<<"$signing_entry"; then
    echo "Android signing alias '$COMMS_APP_ANDROID_KEY_ALIAS' is not a private-key entry." >&2
    return 2
  fi
  unset signing_entry

  if ! (
    umask 077
    validation_dir="$(mktemp -d "${TMPDIR:-/tmp}/comms-app-signing-check.XXXXXX")"
    trap 'rm -rf -- "$validation_dir"' EXIT HUP INT TERM
    keytool -importkeystore \
      -srckeystore "$COMMS_APP_ANDROID_KEYSTORE" \
      -srcstorepass:env COMMS_APP_ANDROID_STORE_PASSWORD \
      -srcalias "$COMMS_APP_ANDROID_KEY_ALIAS" \
      -srckeypass:env COMMS_APP_ANDROID_KEY_PASSWORD \
      -destkeystore "$validation_dir/validation.p12" \
      -deststoretype PKCS12 \
      -deststorepass validation-only \
      -destkeypass validation-only \
      -noprompt \
      >/dev/null 2>&1
  ); then
    cat >&2 <<EOF_SIGNING_KEY
The keystore and alias are valid, but COMMS_APP_ANDROID_KEY_PASSWORD could not
unlock alias '$COMMS_APP_ANDROID_KEY_ALIAS'. The APK build was not started.
EOF_SIGNING_KEY
    return 2
  fi
  echo "Android release signing credentials: valid"

  android_doctor
  apksigner_bin="$(find_apksigner)"
  if [[ -z "$apksigner_bin" || ! -x "$apksigner_bin" ]]; then
    echo "apksigner not found in the Android SDK build-tools or PATH." >&2
    return 127
  fi

  # Capture the expected signer certificate fingerprint from the operator keystore
  # so the post-build verification can prove the APK was signed by *that* key, not
  # merely by any valid key.
  if ! expected_fingerprint="$(apk_expected_signing_fingerprint)"; then
    echo "Could not read the SHA-256 fingerprint from the configured keystore." >&2
    echo "Check COMMS_APP_ANDROID_KEYSTORE / _KEY_ALIAS / _STORE_PASSWORD." >&2
    return 2
  fi

  remove_cache_paths "$android_apk_root"
  run_android_tauri_build --apk --ci --verbose "$@"
  apk_path="$(latest_apk release)"
  if [[ -z "$apk_path" || ! -f "$apk_path" ]]; then
    echo "No signed release APK found under $android_apk_root." >&2
    return 1
  fi
  if ! apk_verify_signer_fingerprint "$apksigner_bin" "$apk_path" "$expected_fingerprint"; then
    echo "APK signature verification failed or signer fingerprint mismatch: $apk_path" >&2
    echo "Expected SHA-256 (from keystore): $expected_fingerprint" >&2
    return 1
  fi
  echo "Signed release APK: $apk_path"
  echo "Release APK signer SHA-256: $expected_fingerprint"
}

# Print the SHA-256 certificate fingerprint of the configured Android signing
# alias as lowercase hex without separators so it can be compared verbatim
# against apksigner output.
apk_expected_signing_fingerprint() {
  local signing_entry sha256_line hex
  if ! signing_entry="$(keytool \
    -J-Duser.language=en \
    -J-Duser.country=US \
    -list -v \
    -keystore "$COMMS_APP_ANDROID_KEYSTORE" \
    -storepass:env COMMS_APP_ANDROID_STORE_PASSWORD \
    -alias "$COMMS_APP_ANDROID_KEY_ALIAS" \
    2>/dev/null)"; then
    return 1
  fi
  sha256_line="$(grep -Ei '^[[:space:]]*SHA256:[[:space:]]' <<<"$signing_entry" | head -n1)"
  hex="${sha256_line#*:}"
  normalize_sha256_fingerprint "$hex"
}

normalize_sha256_fingerprint() {
  local fingerprint="${1,,}"
  fingerprint="${fingerprint//[:[:space:]]/}"
  [[ "$fingerprint" =~ ^[0-9a-f]{64}$ ]] || return 1
  printf '%s\n' "$fingerprint"
}

# Verify an APK with apksigner and require the signer certificate SHA-256 to
# match `expected_hex` (64 lowercase hex chars). Release artifacts are expected
# to have exactly one signer; an unexpected additional signer is rejected.
apk_verify_signer_fingerprint() {
  local apksigner_bin="$1" apk_path="$2" expected_hex="$3"
  local actual_hex verify_output
  local -a signer_fingerprints=()
  if ! verify_output="$("$apksigner_bin" verify --verbose --print-certs "$apk_path" 2>&1)"; then
    return 1
  fi
  mapfile -t signer_fingerprints < <(
    sed -nE 's/^[[:space:]]*Signer #[0-9]+ certificate SHA-256 digest:[[:space:]]*//p' \
      <<<"$verify_output"
  )
  [[ ${#signer_fingerprints[@]} -eq 1 ]] || return 1
  actual_hex="$(normalize_sha256_fingerprint "${signer_fingerprints[0]}")" || return 1
  [[ "$actual_hex" == "$expected_hex" ]]
}

case "$cmd" in
  help | --help | -h)
    show_help
    ;;

  __desktop)
    run_native_desktop_project 1 "$@"
    ;;

  two)
    run_native_desktop_project 2 "$@"
    ;;

  android)
    run_clean_android_project "$@"
    ;;

  setup)
    setup_desktop_project "$@"
    ;;

  cache)
    manage_cache "$@"
    ;;

  desktop-doctor)
    desktop_doctor "$@"
    ;;

  desktop-check)
    desktop_check "$@"
    ;;

  install-deps)
    install_node_dependencies
    ;;

  verify)
    verify_project
    ;;

  audit)
    audit_project
    ;;

  clean-node-cache)
    clear_node_caches
    ;;

  clean-cache)
    clear_build_caches
    ;;

  clear-runtime-cache)
    clear_runtime_cache
    ;;

  android-clear-data)
    android_clear_data
    ;;

  android-setup)
    android_setup "$@"
    ;;

  android-reset-local)
    android_reset_local "$@"
    ;;

  android-doctor)
    android_doctor "$@"
    ;;

  android-host-report)
    android_host_report
    ;;

  android-install-targets)
    install_android_rust_targets
    ;;

  android-gradle-check)
    android_gradle_check "$@"
    ;;

  android-apk)
    android_apk "$@"
    ;;

  android-project-check)
    android_project_check
    ;;

  generate-icons)
    generate_tauri_icons
    ;;

  android-signed-apk)
    android_signed_apk "$@"
    ;;

  *)
    echo "Unknown command: $cmd" >&2
    echo >&2
    show_help >&2
    exit 1
    ;;
esac
