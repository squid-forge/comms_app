#!/usr/bin/env bash

set -euo pipefail

# Android helpers sourced by run.sh; paths and toolchain state are initialized
# by the entry point before any function is invoked.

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
  require_ripgrep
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
    && rg -q 'gradle-8\.13-bin\.zip' "$android_wrapper" \
    && rg -q '^distributionSha256Sum=20f1b1176237254a6fc204d8434196fa11a4cfb387567519c61556e8710aed78$' \
      "$android_wrapper" \
    && sha256sum "$android_wrapper_jar" \
    | rg -q '^497c8c2a7e5031f6aa847f88104aa80a93532ec32ee17bdb8d1d2f67a194a9c7  ' \
    && rg -q 'com\.android\.tools\.build:gradle:8\.13\.2' "$android_root_build" \
    && rg -q 'com\.android\.tools\.build:gradle:8\.13\.2' "$android_build_src_build"; then
    echo "Android Gradle toolchain: Gradle 8.13 / AGP 8.13.2 with wrapper checksum"
  else
    echo "Incompatible: Gradle or AGP pins are inconsistent" >&2
    failed=1
  fi

  if [[ -f "$android_gradle_properties" ]] \
    && ! rg -q '^android\.(builtInKotlin|newDsl)=' "$android_gradle_properties" \
    && rg -q 'org\.jetbrains\.kotlin\.android' \
      "$tauri_src_dir/gen/android/app/build.gradle.kts" \
    && rg -q 'org\.jetbrains\.kotlin:kotlin-gradle-plugin:2\.3\.21' "$android_root_build"; then
    echo "Android Kotlin compiler: standalone Kotlin 2.3.21 Gradle plugin"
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
    echo "Android libraries: configured pins (native compatibility requires a build)"
  else
    echo "Incompatible: Android library pins differ from the configured baseline" >&2
    failed=1
  fi

  if [[ -f "$tauri_src_dir/gen/android/app/build.gradle.kts" ]] \
    && rg -q 'ndkVersion = "28\.2\.13676358"' "$tauri_src_dir/gen/android/app/build.gradle.kts" \
    && ! rg -q 'keepDebugSymbols|isJniDebuggable\s*=\s*true' \
      "$tauri_src_dir/gen/android/app/build.gradle.kts"; then
    echo "Android native packaging: NDK 28.2 pinned; debug symbols excluded from APKs"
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
      echo "Java ${java_major:-unknown} is unsupported; Gradle 8.13 requires JDK $minimum_android_jdk through $maximum_android_jdk." >&2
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
