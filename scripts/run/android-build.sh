#!/usr/bin/env bash

set -euo pipefail

# Android helpers sourced by run.sh; paths and toolchain state are initialized
# by the entry point before any function is invoked.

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
  local clean_build="$1" apksigner_bin="" zipalign_bin=""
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
  zipalign_bin="$(dirname "$apksigner_bin")/zipalign"
  if [[ ! -x "$zipalign_bin" ]] \
    || ! "$zipalign_bin" -c -P 16 4 "$built_android_apk"; then
    echo "Generated debug APK failed 16 KB packaging alignment: $built_android_apk" >&2
    return 1
  fi
  echo "Debug APK packaging alignment: verified (16 KB native libraries)"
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
  echo "To update, install, and launch while retaining app data, use: ./run.sh android"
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
