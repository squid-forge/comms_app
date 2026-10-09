# Native PowerShell APK workflow. Desktop launch remains browser-based.
function Get-CommsAndroidTarget {
  param([string[]]$Arguments)

  if ($null -eq $Arguments -or $Arguments.Count -eq 0) { return "aarch64" }
  if ($Arguments.Count -ne 2 -or $Arguments[0] -ne "--target" -or
      $Arguments[1] -notin @("aarch64", "armv7", "i686", "x86_64")) {
    throw "Usage: .\run.ps1 android-apk [--target aarch64|armv7|i686|x86_64]"
  }
  return $Arguments[1]
}

function Assert-CommsAndroidTools {
  Require-Windows
  if ([string]::IsNullOrWhiteSpace($env:JAVA_HOME)) {
    throw "Set JAVA_HOME to a JDK 17 installation."
  }
  $javaRelease = Join-Path $env:JAVA_HOME "release"
  if (-not (Test-Path -LiteralPath $javaRelease -PathType Leaf) -or
      [IO.File]::ReadAllText($javaRelease) -notmatch '(?m)^JAVA_VERSION="17\.') {
    throw "Android packaging requires JDK 17 in JAVA_HOME."
  }
  foreach ($tool in @("bin/java.exe", "bin/javac.exe")) {
    if (-not (Test-Path -LiteralPath (Join-Path $env:JAVA_HOME $tool) -PathType Leaf)) {
      throw "JAVA_HOME is missing $tool."
    }
  }
  $sdk = $env:ANDROID_HOME
  if ([string]::IsNullOrWhiteSpace($sdk)) { $sdk = $env:ANDROID_SDK_ROOT }
  if ([string]::IsNullOrWhiteSpace($sdk) -and
      -not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    $sdk = Join-Path $env:LOCALAPPDATA "Android/Sdk"
  }
  if ([string]::IsNullOrWhiteSpace($sdk)) {
    throw "Set ANDROID_HOME to the Android SDK installation."
  }
  $sdk = [IO.Path]::GetFullPath($sdk)
  foreach ($required in @(
      "platforms/android-36/android.jar",
      "build-tools/36.0.0/apksigner.bat",
      "build-tools/36.0.0/zipalign.exe",
      "ndk/28.2.13676358/source.properties"
    )) {
    if (-not (Test-Path -LiteralPath (Join-Path $sdk $required) -PathType Leaf)) {
      throw "Android SDK is missing $required. Install it with Android Studio's SDK Manager."
    }
  }
  return $sdk
}

function Build-CommsAndroidApk {
  param([string[]]$Arguments)

  $target = Get-CommsAndroidTarget $Arguments
  $sdk = Assert-CommsAndroidTools
  Install-ProjectTools
  $env:ANDROID_HOME = $sdk
  $env:ANDROID_SDK_ROOT = $sdk
  $env:NDK_HOME = Join-Path $sdk "ndk/28.2.13676358"
  $env:ANDROID_NDK_HOME = $env:NDK_HOME
  $env:COMMS_APP_ANDROID_BUILD_TOOLS_VERSION = "36.0.0"
  $env:CARGO_PROFILE_DEV_DEBUG = "0"
  $env:CARGO_PROFILE_DEV_STRIP = "debuginfo"
  $cacheRoot = Resolve-RunnerPath "COMMS_APP_CACHE_ROOT" ".cache"
  $env:GRADLE_USER_HOME = Resolve-RunnerPath "COMMS_APP_GRADLE_HOME" (Join-Path $cacheRoot "gradle-home")
  $env:ANDROID_USER_HOME = Resolve-RunnerPath "COMMS_APP_ANDROID_USER_HOME" (Join-Path $cacheRoot "android-user")
  foreach ($path in @($RepoRoot, $env:CARGO_TARGET_DIR, $env:GRADLE_USER_HOME)) {
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($path))
    if ($drive.AvailableFreeSpace -lt 4GB) {
      throw "Android packaging needs at least 4 GiB free on $($drive.Name). Use cache clean/prune to reclaim rebuildable output."
    }
  }
  $env:Path = "$(Join-Path $env:JAVA_HOME 'bin')$([IO.Path]::PathSeparator)$env:Path"
  $rustTargets = @{
    aarch64 = "aarch64-linux-android"
    armv7 = "armv7-linux-androideabi"
    i686 = "i686-linux-android"
    x86_64 = "x86_64-linux-android"
  }
  Invoke-Checked "rustup" @("target", "add", "--toolchain", $RequiredRustChannel, $rustTargets[$target])
  $tauri = Join-Path $ClientRoot "node_modules/.bin/tauri.cmd"
  Invoke-Checked $tauri @("icon", "../../app-icon.png") $ClientRoot
  $started = [DateTime]::UtcNow
  Invoke-Checked $tauri @("android", "build", "--debug", "--apk", "--ci", "--target", $target) $ClientRoot
  $apkRoot = Join-Path $ClientRoot "src-tauri/gen/android/app/build/outputs/apk"
  $apk = Get-ChildItem -LiteralPath $apkRoot -Filter "*-debug.apk" -File -Recurse |
    Where-Object { $_.LastWriteTimeUtc -ge $started } |
    Sort-Object LastWriteTimeUtc -Descending |
    Select-Object -First 1
  if ($null -eq $apk) { throw "The build did not produce a fresh debug APK." }
  Invoke-Checked (Join-Path $sdk "build-tools/36.0.0/apksigner.bat") @("verify", $apk.FullName)
  Invoke-Checked (Join-Path $sdk "build-tools/36.0.0/zipalign.exe") @("-c", "-P", "16", "4", $apk.FullName)
  Write-Host "Verified debug APK: $($apk.FullName)"
  Write-Host "SHA-256: $((Get-FileHash -LiteralPath $apk.FullName -Algorithm SHA256).Hash.ToLowerInvariant())"
}
