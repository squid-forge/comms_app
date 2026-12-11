param(
  [ValidateSet("two", "restore", "setup", "doctor", "android-apk", "cache", "help")]
  [string]$Command
)

Set-StrictMode -Version 3.0
$ErrorActionPreference = "Stop"

$RepoRoot = [IO.Path]::GetFullPath((Split-Path -Parent $MyInvocation.MyCommand.Path))
$ClientRoot = Join-Path $RepoRoot "apps/client"
. (Join-Path $RepoRoot "scripts/run/windows-desktop.ps1")
. (Join-Path $RepoRoot "scripts/run/windows-android.ps1")
. (Join-Path $RepoRoot "scripts/run/windows-node-dependencies.ps1")

function Read-NodeVersionRequirement {
  $path = Join-Path $RepoRoot ".node-version"
  $raw = [IO.File]::ReadAllText($path).Trim()
  $parsed = $null
  if (-not [version]::TryParse($raw, [ref]$parsed)) {
    throw "Could not read a semantic Node.js version from .node-version."
  }
  return $parsed
}

function Read-RustToolchainChannel {
  $path = Join-Path $RepoRoot "rust-toolchain.toml"
  $match = [regex]::Match(
    [IO.File]::ReadAllText($path),
    '(?m)^\s*channel\s*=\s*"(?<channel>[0-9]+\.[0-9]+\.[0-9]+)"\s*$'
  )
  if (-not $match.Success) {
    throw "Could not read a semantic Rust version from rust-toolchain.toml."
  }
  return $match.Groups["channel"].Value
}

$RequiredNodeVersion = Read-NodeVersionRequirement
$RequiredRustChannel = Read-RustToolchainChannel
$OriginalEnvironment = @{
  CARGO_HOME = [Environment]::GetEnvironmentVariable("CARGO_HOME", "Process")
  CARGO_TARGET_DIR = [Environment]::GetEnvironmentVariable("CARGO_TARGET_DIR", "Process")
  RUSTUP_HOME = [Environment]::GetEnvironmentVariable("RUSTUP_HOME", "Process")
  npm_config_cache = [Environment]::GetEnvironmentVariable("npm_config_cache", "Process")
  Path = [Environment]::GetEnvironmentVariable("Path", "Process")
}

foreach ($androidEnvironmentName in @(
    "ANDROID_HOME", "ANDROID_SDK_ROOT", "NDK_HOME", "ANDROID_NDK_HOME",
    "GRADLE_USER_HOME", "ANDROID_USER_HOME", "CARGO_PROFILE_DEV_DEBUG",
    "CARGO_PROFILE_DEV_STRIP", "COMMS_APP_ANDROID_BUILD_TOOLS_VERSION"
  )) {
  $OriginalEnvironment[$androidEnvironmentName] = [Environment]::GetEnvironmentVariable($androidEnvironmentName, "Process")
}

function Resolve-RunnerPath {
  param(
    [string]$EnvironmentName,
    [string]$DefaultPath
  )

  $configured = [Environment]::GetEnvironmentVariable($EnvironmentName)
  if ([string]::IsNullOrWhiteSpace($configured)) {
    $configured = $DefaultPath
  }
  if (-not [IO.Path]::IsPathRooted($configured)) {
    $configured = Join-Path $RepoRoot $configured
  }
  return [IO.Path]::GetFullPath($configured)
}

function Initialize-RunnerEnvironment {
  $cacheRoot = Resolve-RunnerPath "COMMS_APP_CACHE_ROOT" ".cache"
  $cargoHome = Resolve-RunnerPath "COMMS_APP_CARGO_HOME" (Join-Path $cacheRoot "cargo-home")
  $cargoTarget = Resolve-RunnerPath "COMMS_APP_CARGO_TARGET_DIR" (Join-Path $cacheRoot "target")
  $rustupHome = Resolve-RunnerPath "COMMS_APP_RUSTUP_HOME" (Join-Path $cacheRoot "rustup-home")
  $npmCache = Resolve-RunnerPath "COMMS_APP_NPM_CACHE" (Join-Path $cacheRoot "npm-cache")

  foreach ($directory in @(
      $cacheRoot,
      $cargoHome,
      (Join-Path $cargoHome "bin"),
      $cargoTarget,
      $rustupHome,
      $npmCache
    )) {
    [IO.Directory]::CreateDirectory($directory) | Out-Null
  }

  $env:CARGO_HOME = $cargoHome
  $env:CARGO_TARGET_DIR = $cargoTarget
  $env:RUSTUP_HOME = $rustupHome
  $env:npm_config_cache = $npmCache
  $cargoBin = Join-Path $cargoHome "bin"
  if (-not ($env:Path.Split([IO.Path]::PathSeparator) -contains $cargoBin)) {
    $env:Path = "$cargoBin$([IO.Path]::PathSeparator)$env:Path"
  }
}

function Restore-RunnerEnvironment {
  foreach ($entry in $OriginalEnvironment.GetEnumerator()) {
    if ($null -eq $entry.Value) {
      Remove-Item -LiteralPath "Env:$($entry.Key)" -ErrorAction SilentlyContinue
    }
    else {
      Set-Item -LiteralPath "Env:$($entry.Key)" -Value $entry.Value
    }
  }
}

function Require-Windows {
  if ($env:OS -ne "Windows_NT") {
    throw "run.ps1 supports Windows only; use ./run.sh on Linux or macOS."
  }
}

function Require-Command {
  param(
    [string]$Name,
    [string]$InstallHint
  )

  if ($null -eq (Get-Command $Name -ErrorAction SilentlyContinue)) {
    throw "Missing $Name. $InstallHint"
  }
}

function Assert-NodeVersion {
  $rawVersion = (& node --version).Trim().TrimStart("vV".ToCharArray())
  if ($LASTEXITCODE -ne 0) {
    throw "node --version failed with exit code $LASTEXITCODE."
  }
  $nodeVersion = [version]($rawVersion.Split("-")[0])
  if ($nodeVersion -lt $RequiredNodeVersion) {
    throw "Node.js $nodeVersion is too old; install Node.js $RequiredNodeVersion or newer."
  }
}

function Invoke-Checked {
  param(
    [string]$Executable,
    [string[]]$Arguments,
    [string]$WorkingDirectory = $RepoRoot
  )

  Push-Location -LiteralPath $WorkingDirectory
  try {
    & $Executable @Arguments
    if ($LASTEXITCODE -ne 0) {
      throw "$Executable exited with code $LASTEXITCODE."
    }
  }
  finally {
    Pop-Location
  }
}

function Assert-HostTools {
  Require-Command "node" "Install a current Node.js release from nodejs.org."
  Require-Command "npm" "Install npm with Node.js."
  Require-Command "rustup" "Install rustup from rustup.rs."
  Assert-NodeVersion
  Assert-WindowsDesktopPrerequisites
}

function Assert-WindowsDesktopPrerequisites {
  $vsWhereCandidates = @()
  foreach ($programFilesRoot in @(${env:ProgramFiles(x86)}, $env:ProgramFiles)) {
    if (-not [string]::IsNullOrWhiteSpace($programFilesRoot)) {
      $vsWhereCandidates += Join-Path $programFilesRoot "Microsoft Visual Studio/Installer/vswhere.exe"
    }
  }
  $vsWhere = $vsWhereCandidates |
    Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } |
    Select-Object -First 1
  if ($null -eq $vsWhere) {
    throw "Missing Visual Studio Installer diagnostics (vswhere.exe). Install Visual Studio 2022 Build Tools with the 'Desktop development with C++' workload."
  }
  $visualStudioPath = (& $vsWhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath) -join ""
  if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($visualStudioPath)) {
    throw "Visual Studio 2022 C++ build tools are incomplete. Add the 'Desktop development with C++' workload."
  }

  Write-Host "      Visual Studio C++ tools: $visualStudioPath"
}

function Install-ProjectTools {
  param([switch]$ForLaunch)

  Require-Windows
  Initialize-RunnerEnvironment
  Write-Host "[1/4] Checking Node.js, npm, and rustup..."
  Assert-HostTools
  Write-Host "[2/4] Installing or refreshing the project Rust toolchain ($RequiredRustChannel)..."
  $installedToolchains = (& rustup toolchain list) -join "`n"
  if ($LASTEXITCODE -ne 0) {
    throw "rustup toolchain list failed with exit code $LASTEXITCODE."
  }
  $escapedRustChannel = [regex]::Escape($RequiredRustChannel)
  if ($installedToolchains -notmatch "(?m)^$escapedRustChannel(?:-|\s)") {
    Invoke-Checked "rustup" @(
      "toolchain", "install", $RequiredRustChannel, "--profile", "minimal",
      "--component", "rustfmt", "--component", "clippy"
    )
  }
  else {
    Write-Host "      Rust $RequiredRustChannel is already installed in the project cache."
  }
  $installedComponents = (& rustup component list --toolchain $RequiredRustChannel --installed) -join "`n"
  if ($LASTEXITCODE -ne 0) {
    throw "rustup component list failed with exit code $LASTEXITCODE."
  }
  $missingComponents = @()
  if ($installedComponents -notmatch "(?m)^rustfmt-") { $missingComponents += "rustfmt" }
  if ($installedComponents -notmatch "(?m)^clippy-") { $missingComponents += "clippy" }
  if ($missingComponents.Count -gt 0) {
    Invoke-Checked "rustup" (@("component", "add", "--toolchain", $RequiredRustChannel) + $missingComponents)
  }
  Require-Command "cargo" "Restart PowerShell after installing rustup."
  Require-Command "rustc" "Restart PowerShell after installing rustup."
  Invoke-Checked "rustc" @("--version")
  Write-Host "[3/4] Installing exact JavaScript dependencies from the lockfile..."
  Install-NodeDependencies
  Write-Host "[4/4] Project tools and dependencies are ready."
  if (-not $ForLaunch) {
    Write-Host "Windows setup complete. Run .\run.ps1 to start the app."
  }
}

function Start-CommsApp {
  param(
    [ValidateSet(1, 2)]
    [int]$InstanceCount = 1,
    [switch]$RestoreSession
  )
  Write-Host "Preparing Secure Comms..."
  Install-ProjectTools -ForLaunch
  Write-Host "Starting Secure Comms..."
  Start-CommsDesktop $InstanceCount -RestoreSession:$RestoreSession
}

function Invoke-RunnerDoctor {
  Require-Windows
  Initialize-RunnerEnvironment
  Assert-HostTools
  Write-Host "Windows runner prerequisites are ready."
}

function Get-CargoBuildCacheRoots {
  $cacheRoot = Resolve-RunnerPath "COMMS_APP_CACHE_ROOT" ".cache"
  return @(
    (Resolve-RunnerPath "COMMS_APP_CARGO_TARGET_DIR" (Join-Path $cacheRoot "target")),
    (Join-Path $RepoRoot "target"),
    (Join-Path $ClientRoot "src-tauri/target")
  )
}

function Get-FixedBuildCachePaths {
  $cacheRoot = Resolve-RunnerPath "COMMS_APP_CACHE_ROOT" ".cache"
  return @(
    (Join-Path $cacheRoot "gradle-project"),
    (Join-Path $ClientRoot "dist"),
    (Join-Path $ClientRoot "coverage"),
    (Join-Path $ClientRoot "src-tauri/gen/android/.gradle"),
    (Join-Path $ClientRoot "src-tauri/gen/android/.kotlin"),
    (Join-Path $ClientRoot "src-tauri/gen/android/.cxx"),
    (Join-Path $ClientRoot "src-tauri/gen/android/.externalNativeBuild"),
    (Join-Path $ClientRoot "src-tauri/gen/android/captures"),
    (Join-Path $ClientRoot "src-tauri/gen/android/build"),
    (Join-Path $ClientRoot "src-tauri/gen/android/app/build"),
    (Join-Path $ClientRoot "src-tauri/gen/android/buildSrc/.gradle"),
    (Join-Path $ClientRoot "src-tauri/gen/android/buildSrc/.kotlin"),
    (Join-Path $ClientRoot "src-tauri/gen/android/buildSrc/build")
  )
}

function Get-BuildCachePaths {
  return @((Get-CargoBuildCacheRoots) + (Get-FixedBuildCachePaths))
}

function Get-PrunableBuildCachePaths {
  $paths = [Collections.Generic.List[string]]::new()
  $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  foreach ($root in (Get-CargoBuildCacheRoots)) {
    if (-not (Test-Path -LiteralPath $root -PathType Container)) { continue }
    $rootItem = Get-Item -LiteralPath $root -Force -ErrorAction Stop
    if (($rootItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw "Refusing linked build-cache root while pruning: $root"
    }
    foreach ($child in (Get-ChildItem -LiteralPath $root -Force -Directory -ErrorAction Stop)) {
      $resolved = [IO.Path]::GetFullPath($child.FullName)
      if ($seen.Add($resolved)) { $paths.Add($resolved) }
    }
  }
  foreach ($candidate in (Get-FixedBuildCachePaths)) {
    if (-not (Test-Path -LiteralPath $candidate)) { continue }
    $resolved = [IO.Path]::GetFullPath($candidate)
    if ($seen.Add($resolved)) { $paths.Add($resolved) }
  }
  return $paths.ToArray()
}

function Get-DirectoryBytes {
  param([string]$Path)

  # Measure-Object omits the Sum property when a tree holds no files, and
  # StrictMode rejects the missing property, so an empty cache directory
  # must not take down read-only diagnostics.
  $measured = Get-ChildItem -LiteralPath $Path -Force -Recurse -File -ErrorAction Stop |
    Measure-Object -Property Length -Sum
  if ($measured.PSObject.Properties["Sum"] -and $null -ne $measured.Sum) {
    return $measured.Sum
  }
  return 0
}

function Show-CacheStatus {
  Initialize-RunnerEnvironment
  Write-Host "Rebuildable output:"
  foreach ($path in (Get-BuildCachePaths)) {
    if (-not (Test-Path -LiteralPath $path)) {
      continue
    }
    $bytes = Get-DirectoryBytes $path
    Write-Host ("  {0:N1} MiB  {1}" -f ($bytes / 1MB), $path)
  }
  Write-Host "App data is stored separately and is never removed by 'cache clean'."
}

function Test-PathSameOrWithin {
  param(
    [string]$Path,
    [string]$Root
  )

  $normalizedPath = [IO.Path]::GetFullPath($Path).TrimEnd([IO.Path]::DirectorySeparatorChar)
  $normalizedRoot = [IO.Path]::GetFullPath($Root).TrimEnd([IO.Path]::DirectorySeparatorChar)
  if ($normalizedPath.Equals($normalizedRoot, [StringComparison]::OrdinalIgnoreCase)) {
    return $true
  }
  $prefix = $normalizedRoot + [IO.Path]::DirectorySeparatorChar
  return $normalizedPath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)
}

function Assert-SafeBuildCachePath {
  param([string]$Path)

  $resolved = [IO.Path]::GetFullPath($Path).TrimEnd([IO.Path]::DirectorySeparatorChar)
  $driveRoot = [IO.Path]::GetPathRoot($resolved).TrimEnd([IO.Path]::DirectorySeparatorChar)
  if ([string]::IsNullOrWhiteSpace($resolved) -or
      $resolved.Equals($driveRoot, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing filesystem root as a cache path: $resolved"
  }
  foreach ($protected in @(
      $env:SystemRoot,
      $env:ProgramFiles,
      ${env:ProgramFiles(x86)},
      $env:ProgramData
    )) {
    if (-not [string]::IsNullOrWhiteSpace($protected) -and
        (Test-PathSameOrWithin $resolved $protected)) {
      throw "Refusing protected system cache path: $resolved"
    }
  }
  foreach ($protectedRoot in @($RepoRoot, $env:USERPROFILE)) {
    if ([string]::IsNullOrWhiteSpace($protectedRoot)) { continue }
    if ((Test-PathSameOrWithin $protectedRoot $resolved)) {
      throw "Refusing a cache path that contains a protected root: $resolved"
    }
  }
  if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
    $profilesRoot = Split-Path -Parent ([IO.Path]::GetFullPath($env:USERPROFILE))
    if ((Test-PathSameOrWithin $resolved $profilesRoot) -and
        -not (Test-PathSameOrWithin $resolved $env:USERPROFILE)) {
      throw "Refusing a cache path in another user profile: $resolved"
    }
  }
  $relativeToDrive = $resolved.Substring([IO.Path]::GetPathRoot($resolved).Length)
  $components = @($relativeToDrive.Split([IO.Path]::DirectorySeparatorChar) |
    Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
  if ($components.Count -lt 2) {
    throw "Refusing overly broad external cache path: $resolved"
  }
  if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE) -and
      (Test-PathSameOrWithin $resolved $env:USERPROFILE)) {
    $relativeToHome = $resolved.Substring([IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd([IO.Path]::DirectorySeparatorChar).Length).TrimStart([IO.Path]::DirectorySeparatorChar)
    $homeComponents = @($relativeToHome.Split([IO.Path]::DirectorySeparatorChar) |
      Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    if ($homeComponents.Count -lt 2) {
      throw "Refusing overly broad cache path under the user profile: $resolved"
    }
  }
  return $resolved
}

function Get-ValidatedBuildCacheTargets {
  param([string[]]$Candidates)

  $targets = @()
  foreach ($candidate in $Candidates) {
    $path = Assert-SafeBuildCachePath $candidate
    if (-not (Test-Path -LiteralPath $path)) {
      continue
    }
    $item = Get-Item -LiteralPath $path -Force -ErrorAction Stop
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw "Refusing linked cache path: $path"
    }
    $linkedChild = Get-ChildItem -LiteralPath $path -Force -Recurse -ErrorAction Stop |
      Where-Object { ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 } |
      Select-Object -First 1
    if ($null -ne $linkedChild) {
      throw "Refusing cache tree containing a link: $($linkedChild.FullName)"
    }
    $targets += $path
  }
  return $targets
}

function Clear-BuildCache {
  Initialize-RunnerEnvironment
  $targets = @(Get-ValidatedBuildCacheTargets (Get-BuildCachePaths))
  Write-Host "Removing rebuildable output only:"
  foreach ($path in $targets) { Write-Host "  $path" }
  foreach ($path in $targets) {
    Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction Stop
  }
  Write-Host "Cache cleanup complete. Dependencies and app data were preserved."
}

function Clear-OldBuildCache {
  param([int]$Days = 30)

  if ($Days -lt 1 -or $Days -gt 36500) {
    throw "Cache age must be a whole number from 1 through 36500 days."
  }
  Initialize-RunnerEnvironment
  $cutoff = [DateTime]::UtcNow.AddDays(-$Days)
  $oldTargets = @()
  foreach ($path in @(Get-ValidatedBuildCacheTargets (Get-PrunableBuildCachePaths))) {
    $recent = (Get-Item -LiteralPath $path -Force -ErrorAction Stop).LastWriteTimeUtc -gt $cutoff
    if (-not $recent) {
      foreach ($entry in (Get-ChildItem -LiteralPath $path -Force -Recurse -ErrorAction Stop)) {
        if ($entry.LastWriteTimeUtc -gt $cutoff) {
          $recent = $true
          break
        }
      }
    }
    if (-not $recent) { $oldTargets += $path }
  }
  if ($oldTargets.Count -eq 0) {
    Write-Host "No rebuildable cache entries have been unchanged for $Days days."
    return
  }
  Write-Host "Removing rebuildable cache entries unchanged for $Days days:"
  foreach ($path in $oldTargets) { Write-Host "  $path" }
  foreach ($path in $oldTargets) {
    Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction Stop
  }
  Write-Host "Old build-cache cleanup complete. Downloads, toolchains, dependencies, and app data were preserved."
}

function Invoke-CacheCommand {
  param([string[]]$Arguments)

  $action = if ($Arguments.Count -eq 0) { "status" } else { $Arguments[0] }
  switch ($action) {
    "status" {
      if ($Arguments.Count -ne 1 -and $Arguments.Count -ne 0) {
        throw "Usage: .\run.ps1 cache status"
      }
      Show-CacheStatus
    }
    "clean" {
      if ($Arguments.Count -ne 1) { throw "Usage: .\run.ps1 cache clean" }
      Clear-BuildCache
    }
    "prune" {
      if ($Arguments.Count -gt 2) { throw "Usage: .\run.ps1 cache prune [DAYS]" }
      $days = 30
      if ($Arguments.Count -eq 2 -and -not [int]::TryParse($Arguments[1], [ref]$days)) {
        throw "Cache age must be a whole number from 1 through 36500 days."
      }
      Clear-OldBuildCache $days
    }
    default { throw "Unknown cache action '$action'. Choose status, clean, or prune." }
  }
}

function Show-Help {
  param([string[]]$Arguments = @())

  if ($Arguments.Count -eq 1 -and $Arguments[0] -eq "--advanced") {
    Show-AdvancedHelp
    return
  }
  if ($Arguments.Count -ne 0) {
    throw "Usage: .\run.ps1 help [--advanced]"
  }
  Write-Host @'
Secure Comms

Start the app:
  .\run.ps1                  Prepare and open the app in your browser

Other commands:
  .\run.ps1 android-apk      Build an Android APK
  .\run.ps1 doctor           Check desktop requirements if the app will not start
  .\run.ps1 restore          Restore a saved session
  .\run.ps1 two              Open two separate local profiles for testing
  .\run.ps1 help --advanced  Show setup and maintenance commands

First launch builds the app and may take a few minutes. Setup runs automatically.
Keep this terminal open while using the app. Press Ctrl+C to stop it.
'@
}

function Show-AdvancedHelp {
  Write-Host @"
Secure Comms Windows runner

Usage:
  .\run.ps1                     Set up, build, and launch the desktop app
  .\run.ps1 two                 Launch two isolated localhost/browser peers

Additional options:
  .\run.ps1 setup              Prepare this computer for Secure Comms
  .\run.ps1 doctor             Check Windows build prerequisites without setup
  .\run.ps1 android-apk [--target aarch64|armv7|i686|x86_64]
                                Build and verify an Android debug APK
  .\run.ps1 cache [status|clean|prune] [DAYS]
                                Inspect or remove rebuildable output
  .\run.ps1 help --advanced    Show all commands and requirements

Host prerequisites:
  Windows 10/11, PowerShell 5.1+, Node.js $RequiredNodeVersion+, rustup, and the Visual Studio
  2022 Build Tools 'Desktop development with C++' workload, and a default browser.

Examples:
  .\run.ps1
  .\run.ps1 two

Every run checks setup and explains each step. Rust, Cargo, npm, and build data
stay under .cache by default. Desktop sessions are temporary unless
COMMS_APP_STATE_ROOT is set to opt into legacy autosaving. Cache cleanup
preserves existing profiles. Runner environment changes are
restored when the command exits.
"@
}

# Tests dot-source this file to exercise the same functions without dispatching
# a user command or mutating the caller's environment.
if ($MyInvocation.InvocationName -eq ".") {
  return
}

$failed = $false
try {
  $remainingArguments = @($args)
  if ([string]::IsNullOrWhiteSpace($Command)) {
    Start-CommsApp
  }
  else {
    switch ($Command) {
      "restore" {
        if ($remainingArguments.Count -ne 0) {
          throw "restore does not accept additional arguments."
        }
        Start-CommsApp -RestoreSession
      }
      "two" {
        if ($remainingArguments.Count -ne 0) {
          throw "two does not accept command-line arguments."
        }
        Start-CommsApp -InstanceCount 2
      }
      "setup" {
        if ($remainingArguments.Count -ne 0) {
          throw "setup does not accept additional arguments."
        }
        Install-ProjectTools
      }
      "doctor" {
        if ($remainingArguments.Count -ne 0) {
          throw "doctor does not accept additional arguments."
        }
        Invoke-RunnerDoctor
      }
      "android-apk" { Build-CommsAndroidApk $remainingArguments }
      "cache" { Invoke-CacheCommand $remainingArguments }
      "help" {
        Show-Help -Arguments $remainingArguments
      }
    }
  }
}
catch {
  [Console]::Error.WriteLine("Error: $($_.Exception.Message)")
  $failed = $true
}
finally {
  Restore-RunnerEnvironment
}
if ($failed) {
  exit 1
}
