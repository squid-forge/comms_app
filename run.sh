#!/usr/bin/env bash

set -euo pipefail

# macOS ships Bash 3.2 and BSD utilities. Discover standard Homebrew
# installations without changing shell profiles or installing system packages.
if [[ "$(uname -s)" == Darwin ]]; then
  assert_macos_tool_path() {
    runner_inspected="$1"
    while :; do
      runner_mode="$(/usr/bin/stat -L -f '%Lp' "$runner_inspected")"
      runner_owner="$(/usr/bin/stat -L -f '%u' "$runner_inspected")"
      if [[ "$runner_owner" != 0 && "$runner_owner" != "$(id -u)" ]] \
        || ((8#$runner_mode & 0022)); then
        echo "Refusing untrusted Homebrew tools: $runner_inspected" >&2
        exit 2
      fi
      [[ "$runner_inspected" == / ]] && break
      runner_inspected="${runner_inspected%/*}"
      runner_inspected="${runner_inspected:-/}"
    done
  }
  for runner_brew_prefix in /opt/homebrew /usr/local; do
    for runner_tool_dir in \
      "$runner_brew_prefix/opt/coreutils/libexec/gnubin" \
      "$runner_brew_prefix/opt/findutils/libexec/gnubin"; do
      [[ -d "$runner_tool_dir" ]] || continue
      assert_macos_tool_path "$runner_tool_dir"
      export PATH="$runner_tool_dir:$PATH"
    done
  done
  if ((BASH_VERSINFO[0] < 4 || BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] < 4)); then
    for runner_bash in /opt/homebrew/bin/bash /usr/local/bin/bash; do
      [[ -x "$runner_bash" ]] || continue
      assert_macos_tool_path "$runner_bash"
      if "$runner_bash" -c \
        '((BASH_VERSINFO[0] > 4 || BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4))'; then
        exec "$runner_bash" "$0" "$@"
      fi
    done
  fi
fi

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
    echo "On macOS run: brew install bash coreutils findutils" >&2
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
  if [[ $failed -ne 0 ]]; then
    echo "This script requires GNU coreutils and GNU findutils on PATH." >&2
    echo "On macOS install coreutils and findutils with Homebrew." >&2
    echo "Standard /opt/homebrew and /usr/local installations are detected automatically." >&2
    exit 2
  fi
}
require_gnu_runner_tools

# Launching the desktop app never needs ripgrep; only verification and the
# Android project checks use it, so a stock Debian/Ubuntu/Arch host can run
# and try the app before installing extra tooling.
require_ripgrep() {
  if ! command -v rg >/dev/null 2>&1; then
    echo "This command requires ripgrep on PATH." >&2
    echo "Install it with your system package manager (ripgrep or rg)." >&2
    exit 2
  fi
}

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
  if [[ $# -eq 1 && "$1" == --advanced ]]; then
    show_advanced_help
    return
  fi
  [[ $# -eq 0 ]] || {
    echo "Usage: ./run.sh help [--advanced]" >&2
    return 2
  }
  cat <<'EOF_HELP'
Secure Comms

Start the app:
  ./run.sh                   Prepare and open the app in your browser

Other commands:
  ./run.sh android           Build, install, and open on a connected Android device
  ./run.sh android-apk       Build an Android APK without installing it
  ./run.sh doctor            Check desktop requirements if the app will not start
  ./run.sh two               Open two separate local profiles for testing
  ./run.sh help --advanced   Show setup, maintenance, and developer commands

First launch builds the app and may take a few minutes. Setup runs automatically.
Keep this terminal open while using the app. Press Ctrl+C to stop it.
EOF_HELP
}

show_advanced_help() {
  cat <<'EOF_HELP'
Comms App runner

Usage:
  ./run.sh                            Set up, build, and launch the desktop app
  ./run.sh two                        Launch two isolated browser peers
  ./run.sh android [options]          Build, update, and launch Android (preserves data)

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
  ./run.sh clear-runtime-cache peer-a  Remove one labeled profile (default|peer-a|peer-b)
  ./run.sh generate-icons              Explicitly regenerate tracked Tauri icon assets
  ./run.sh doctor                      Check desktop requirements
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
  ./run.sh help --advanced             Show all commands and environment options

The runner requires Bash >= 4.4 plus GNU coreutils and GNU findutils. ripgrep is
only needed for verify and the Android project checks. macOS users need
Homebrew Bash plus coreutils/findutils with their gnubin directories on PATH.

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

# shellcheck source=scripts/run/android-tools.sh
source "$repo_root/scripts/run/android-tools.sh"

build_web() {
  (cd "$tauri_app_dir" && npm run build:web)
}

verify_project() {
  require_ripgrep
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
  node --test scripts/create-build-evidence.test.mjs
  node --test scripts/check-android-credential-context.test.mjs
  bash scripts/run/node-dependencies.test.sh
  bash scripts/run/cache.test.sh
  bash scripts/run/desktop.test.sh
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

# shellcheck source=scripts/run/android-build.sh
source "$repo_root/scripts/run/android-build.sh"

case "$cmd" in
  help | --help | -h)
    show_help "$@"
    ;;

  __desktop)
    run_native_desktop_project 1 "$@"
    ;;

  two)
    run_native_desktop_project 2 "$@"
    ;;

  android)
    run_android_project "$@"
    ;;

  setup)
    setup_desktop_project "$@"
    ;;

  cache)
    manage_cache "$@"
    ;;

  doctor | desktop-doctor)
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
    if [[ "$#" -gt 0 ]]; then
      clear_runtime_profile "${1}"
    else
      clear_runtime_cache
    fi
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
