#!/usr/bin/env bash

set -euo pipefail

# Host setup helpers sourced by run.sh; function lookups occur when invoked.

missing_android_host_packages=()

java_home_specification_version() {
  local java_home="$1"
  [[ -x "$java_home/bin/java" ]] || return 1
  "$java_home/bin/java" -XshowSettings:properties -version 2>&1 \
    | awk -F'= ' '/java.specification.version/ { print $2; exit }'
}

java_home_is_android_compatible() {
  local java_home="$1" version=""
  [[ -x "$java_home/bin/java" && -x "$java_home/bin/javac" ]] || return 1
  version="$(java_home_specification_version "$java_home")" \
    && android_jdk_is_supported "$version"
}

activate_android_java_home() {
  local java_home="$1" source="$2"
  export JAVA_HOME="$java_home"
  prepend_trusted_tool_dir "$JAVA_HOME/bin" "Java bin"
  java_home_source="$source"
}

android_rust_toolchain_channel() {
  awk -F'"' '/^[[:space:]]*channel[[:space:]]*=/ { print $2; exit }' \
    "$repo_root/rust-toolchain.toml"
}

append_missing_android_package() {
  local package="$1" existing
  for existing in "${missing_android_host_packages[@]}"; do
    [[ "$existing" == "$package" ]] && return
  done
  missing_android_host_packages+=("$package")
}

plan_android_host_packages() {
  local adb_bin="" adb_output="" node_version=""
  missing_android_host_packages=()

  if [[ -z "${JAVA_HOME:-}" ]] \
    || ! java_home_is_android_compatible "$JAVA_HOME"; then
    append_missing_android_package jdk17-openjdk
  fi
  if ! command -v node >/dev/null 2>&1 \
    || ! command -v npm >/dev/null 2>&1; then
    append_missing_android_package nodejs
    append_missing_android_package npm
  else
    node_version="$(node --version | sed 's/^v//')"
    version_at_least "$node_version" "$required_node_version" \
      || append_missing_android_package nodejs
  fi
  command -v rustup >/dev/null 2>&1 \
    || append_missing_android_package rustup
  adb_bin="$(find_adb 2>/dev/null || true)"
  if [[ -z "$adb_bin" ]]; then
    append_missing_android_package android-tools
  elif adb_output="$("$adb_bin" devices -l 2>&1)" \
    && grep -Fq 'no permissions' <<<"$adb_output" \
    && ! pacman -Q android-udev >/dev/null 2>&1; then
    append_missing_android_package android-udev
  fi
}

install_android_host_packages() {
  local allow_sudo="$1"
  plan_android_host_packages
  if [[ ${#missing_android_host_packages[@]} -eq 0 ]]; then
    echo "Host packages: ready (no sudo required)"
    return
  fi
  if ! command -v pacman >/dev/null 2>&1; then
    echo "Missing host tools and automatic installation is only supported on Arch Linux:" >&2
    printf '  %s\n' "${missing_android_host_packages[@]}" >&2
    return 1
  fi
  echo "Missing Arch host packages: ${missing_android_host_packages[*]}"
  if [[ "$allow_sudo" == false ]]; then
    printf 'Install once with: sudo pacman -S --needed --' >&2
    printf ' %q' "${missing_android_host_packages[@]}" >&2
    echo >&2
    return 1
  fi
  echo "Running one minimal host package transaction; no shell profiles will be changed."
  if ((EUID == 0)); then
    pacman -S --needed -- "${missing_android_host_packages[@]}"
  elif command -v sudo >/dev/null 2>&1; then
    sudo pacman -S --needed -- "${missing_android_host_packages[@]}"
  else
    echo "sudo is unavailable; rerun as root or use ./run.sh android-setup --no-sudo for the command." >&2
    return 1
  fi
  if java_home_is_android_compatible /usr/lib/jvm/java-17-openjdk; then
    activate_android_java_home /usr/lib/jvm/java-17-openjdk "Arch JDK 17 selected for this process"
  fi
}

install_android_rust_targets() {
  local channel="" installed_targets="" target
  local -a missing_targets=()
  if is_container_runtime; then
    echo "Refusing host Android toolchain downloads inside a container." >&2
    echo "Run ./run.sh android-setup from a host shell in this checkout." >&2
    return 2
  fi
  if ! command -v rustup >/dev/null 2>&1; then
    echo "Missing rustup; run ./run.sh android-setup to install host requirements." >&2
    return 127
  fi
  channel="$(android_rust_toolchain_channel)"
  [[ -n "$channel" ]] || {
    echo "Could not read the pinned Rust channel from rust-toolchain.toml." >&2
    return 2
  }
  echo "Workspace Rust toolchain: $RUSTUP_HOME ($channel)"
  if ! rustup toolchain list | awk '{print $1}' \
    | grep -Eq "^${channel//./\\.}(-|$)"; then
    rustup toolchain install "$channel" --profile minimal \
      --component clippy --component rustfmt
  else
    rustup component add --toolchain "$channel" clippy rustfmt
  fi
  installed_targets="$(rustup target list --toolchain "$channel" --installed)"
  for target in "${android_rust_targets[@]}"; do
    grep -Fxq "$target" <<<"$installed_targets" \
      || missing_targets+=("$target")
  done
  if [[ ${#missing_targets[@]} -gt 0 ]]; then
    rustup target add --toolchain "$channel" "${missing_targets[@]}"
  fi
  echo "Android Rust targets: ready in the workspace cache"
}

android_setup() {
  local allow_sudo=true
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --no-sudo) allow_sudo=false ;;
      *)
        echo "Usage: ./run.sh android-setup [--no-sudo]" >&2
        return 2
        ;;
    esac
    shift
  done
  if is_container_runtime; then
    echo "Android setup must run from the host checkout, not a container." >&2
    return 2
  fi
  install_android_host_packages "$allow_sudo"
  check_node_toolchain
  install_node_dependencies
  install_android_rust_targets
  android_doctor
  echo "Android requirements: ready"
  echo "Workspace caches: $project_cache_root"
}

android_run() {
  local adb_bin=""
  if ! android_doctor >/dev/null 2>&1; then
    android_setup
  fi
  adb_bin="$(find_adb 2>/dev/null || true)"
  if [[ -z "$adb_bin" ]] || ! resolve_android_device "$adb_bin"; then
    echo "Connect and authorize a device before running ./run.sh android." >&2
    echo "Use ./run.sh android-apk for an APK-only build." >&2
    return 1
  fi
  android_device "$@"
}

android_reset_local() {
  if [[ $# -ne 0 ]]; then
    echo "Usage: ./run.sh android-reset-local" >&2
    return 2
  fi
  check_android_build_locks
  if [[ -d "$host_gradle_home/daemon" ]]; then
    "$tauri_src_dir/gen/android/gradlew" --stop --console=plain
  fi
  remove_cache_paths \
    "$host_cargo_home" \
    "${RUSTUP_HOME:-$project_cache_root/rustup-home}" \
    "$host_gradle_home" \
    "$host_npm_cache" \
    "$host_android_user_home" \
    "$CARGO_TARGET_DIR" \
    "$gradle_project_cache" \
    "$tauri_app_dir/node_modules" \
    "$tauri_app_dir/dist" \
    "${android_build_paths[@]}" \
    "${tauri_android_generated_paths[@]}"
  echo "Removed runner-managed Android toolchains, downloads, preferences, and build output."
  echo "Host packages, SDK/NDK, shell profiles, and caller environment were unchanged."
  echo "A physical device may request USB authorization again after the Android key cache reset."
}

# Discover Android tools only for commands that use them.
discover_android_host() {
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
}
