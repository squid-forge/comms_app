Set-StrictMode -Version 3.0

function Get-NativeDesktopProfile {
  if ([string]::IsNullOrWhiteSpace($env:COMMS_APP_NATIVE_PROFILE) -or $env:COMMS_APP_NATIVE_PROFILE -eq "debug") {
    return "debug"
  }
  if ($env:COMMS_APP_NATIVE_PROFILE -eq "release") { return "release" }
  throw "COMMS_APP_NATIVE_PROFILE must be debug or release."
}

function Build-CommsDesktopApplication {
  param([string]$Profile)

  Write-Host "Building the native Rust backend and web interface..."
  Invoke-Checked "npm" @("run", "build:web") $ClientRoot
  $cargoArguments = @("build", "--locked", "-p", "secure-comms-backend", "--features", "desktop-release")
  if ($Profile -eq "release") {
    $cargoArguments += "--release"
  }
  Invoke-Checked "cargo" $cargoArguments
}

function Get-CommsNativeStateRoot {
  $cacheRoot = Resolve-RunnerPath "COMMS_APP_CACHE_ROOT" ".cache"
  $defaultStateRoot = Join-Path $cacheRoot "state"
  if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    $defaultStateRoot = Join-Path $env:LOCALAPPDATA "CommsApp/profiles"
  }
  return Resolve-RunnerPath "COMMS_APP_STATE_ROOT" $defaultStateRoot
}

function Initialize-CommsNativeDataDirectory {
  param(
    [string]$StateRoot,
    [ValidateSet("desktop-default", "desktop-peer-a", "desktop-peer-b")]
    [string]$PeerName
  )

  $dataDirectory = Join-Path $StateRoot $PeerName
  foreach ($path in @($StateRoot, $dataDirectory)) {
    if (-not (Test-Path -LiteralPath $path)) {
      [IO.Directory]::CreateDirectory($path) | Out-Null
    }
    $item = Get-Item -LiteralPath $path -Force -ErrorAction Stop
    if (-not $item.PSIsContainer -or
        ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw "Refusing linked or non-directory desktop profile path: $path"
    }
  }
  return $dataDirectory
}

function Start-CommsNativeProcess {
  param(
    [string]$Binary,
    [string]$ProfileName,
    [switch]$RestoreSession
  )

  $names = @(
    "COMMS_APP_SECURE_HOST",
    "COMMS_APP_SECURE_PORT",
    "COMMS_APP_SECURE_PUBLIC_DIR",
    "COMMS_APP_SECURE_STATE_DIR",
    "COMMS_APP_DIAGNOSTICS_DIR",
    "COMMS_APP_INSTANCE_LABEL"
  )
  $original = @{}
  foreach ($name in $names) {
    $original[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
  }
  try {
    $env:COMMS_APP_SECURE_HOST = "127.0.0.1"
    $env:COMMS_APP_SECURE_PORT = "0"
    $env:COMMS_APP_SECURE_PUBLIC_DIR = Join-Path $ClientRoot "dist"
    if (-not [string]::IsNullOrWhiteSpace($env:COMMS_APP_STATE_ROOT)) {
      $dataDirectory = Initialize-CommsNativeDataDirectory (Get-CommsNativeStateRoot) $ProfileName
      $env:COMMS_APP_SECURE_STATE_DIR = $dataDirectory
      $env:COMMS_APP_DIAGNOSTICS_DIR = Join-Path $dataDirectory "diagnostics"
    }
    $env:COMMS_APP_INSTANCE_LABEL = $ProfileName
    $launchArguments = @("--launch-browser")
    if ($RestoreSession) { $launchArguments += "--restore-session" }
    return Start-Process -FilePath $Binary -ArgumentList $launchArguments -NoNewWindow -PassThru
  }
  finally {
    foreach ($name in $names) {
      [Environment]::SetEnvironmentVariable($name, $original[$name], "Process")
    }
  }
}

function Stop-CommsNativeProcess {
  param([Diagnostics.Process]$Process)
  if ($null -eq $Process) { return }
  $Process.Refresh()
  if (-not $Process.HasExited) {
    Stop-Process -Id $Process.Id -ErrorAction SilentlyContinue
    $Process.WaitForExit(5000) | Out-Null
  }
}

function Start-CommsDesktop {
  param([ValidateSet(1, 2)][int]$InstanceCount, [switch]$RestoreSession)

  $profile = Get-NativeDesktopProfile
  Build-CommsDesktopApplication $profile
  $binary = Join-Path $env:CARGO_TARGET_DIR "$profile/secure-comms-backend.exe"
  if (-not (Test-Path -LiteralPath $binary -PathType Leaf)) {
    throw "Desktop backend build completed without producing $binary."
  }
  if ($InstanceCount -eq 1) {
    Write-Host "Opening Secure Comms in the default browser. Press Ctrl+C to stop it."
    $process = $null
    try {
      $process = Start-CommsNativeProcess $binary "desktop-default" -RestoreSession:$RestoreSession
      while (-not $process.WaitForExit(250)) {}
      if ($process.ExitCode -ne 0) { throw "Secure Comms exited with code $($process.ExitCode)." }
    }
    finally {
      Stop-CommsNativeProcess $process
    }
    return
  }

  $peerA = $null
  $peerB = $null
  try {
    Write-Host "Opening isolated browser peer A..."
    $peerA = Start-CommsNativeProcess $binary "desktop-peer-a"
    Write-Host "Opening isolated browser peer B..."
    $peerB = Start-CommsNativeProcess $binary "desktop-peer-b"
    Write-Host "Both peers are running. Press Ctrl+C to stop both local services."
    while (-not $peerA.HasExited -and -not $peerB.HasExited) {
      Start-Sleep -Milliseconds 250
      $peerA.Refresh()
      $peerB.Refresh()
    }
  }
  finally {
    Stop-CommsNativeProcess $peerA
    Stop-CommsNativeProcess $peerB
  }
}
