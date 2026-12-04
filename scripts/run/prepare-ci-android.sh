#!/usr/bin/env bash

set -euo pipefail

export JAVA_HOME="${JAVA_HOME_17_X64:?Missing JDK 17 on the hosted runner}"
export PATH="$JAVA_HOME/bin:$PATH"

if ! command -v rg >/dev/null; then
  sudo apt-get update
  sudo apt-get install --yes ripgrep
fi

sdkmanager="$(find "$ANDROID_HOME/cmdline-tools" -type f -executable -path '*/bin/sdkmanager' -print -quit)"
if [[ -z "$sdkmanager" ]]; then
  echo "Android SDK command-line tools are missing from the hosted runner." >&2
  exit 1
fi
"$sdkmanager" --sdk_root="$ANDROID_HOME" \
  'platforms;android-36' 'build-tools;36.0.0' 'ndk;28.2.13676358' 'platform-tools'
rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android

# Runner images allow group writes to tool folders. Limit writes before
# run.sh adds these directories to PATH.
jdk_bin="$(realpath -- "$JAVA_HOME/bin")"
sdk_root="$(realpath -- "$ANDROID_HOME")"
sdk_tools_bin="$(dirname -- "$(realpath -- "$sdkmanager")")"
sudo chmod go-w -- \
  "$jdk_bin" "$(dirname -- "$jdk_bin")" \
  "$sdk_tools_bin" "$(dirname -- "$sdk_tools_bin")" \
  "$sdk_root/cmdline-tools" "$sdk_root/platform-tools" \
  "$sdk_root" "$(dirname -- "$sdk_root")"

{
  printf 'COMMS_APP_JAVA_HOME=%s\n' "$JAVA_HOME"
  printf 'COMMS_APP_RUSTUP_HOME=%s\n' "${RUSTUP_HOME:-$HOME/.rustup}"
  printf 'COMMS_APP_NDK_HOME=%s\n' "$ANDROID_HOME/ndk/28.2.13676358"
  printf 'COMMS_APP_ANDROID_BUILD_TOOLS_VERSION=36.0.0\n'
} >>"$GITHUB_ENV"
