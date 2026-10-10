Set-StrictMode -Version 3.0
$ErrorActionPreference = "Stop"

$testRoot = Join-Path ([IO.Path]::GetTempPath()) ("comms-windows-runner-" + [guid]::NewGuid().ToString("N"))
$expectedPrefix = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
$originalPath = $env:Path
$originalClientRoot = $null
$originalLocalAppData = $env:LOCALAPPDATA
$originalStateRoot = $env:COMMS_APP_STATE_ROOT

try {
  [IO.Directory]::CreateDirectory($testRoot) | Out-Null
  $fixtureClient = Join-Path $testRoot "repository/apps/client"
  $fakeBin = Join-Path $testRoot "bin"
  [IO.Directory]::CreateDirectory($fixtureClient) | Out-Null
  [IO.Directory]::CreateDirectory($fakeBin) | Out-Null
  [IO.File]::WriteAllText((Join-Path $fixtureClient "package.json"), '{"name":"fixture","version":"1.0.0"}')
  [IO.File]::WriteAllText((Join-Path $fixtureClient "package-lock.json"), '{"name":"fixture","lockfileVersion":3}')
  $fakeNpm = @'
@echo off
if "%1"=="--version" (
  echo 11.5.0
  exit /b 0
)
echo ci>>"%FAKE_NPM_LOG%"
if "%FAKE_NPM_FAIL%"=="1" exit /b 19
mkdir node_modules 2>nul
echo {"lockfileVersion":3}>node_modules\.package-lock.json
echo installed>node_modules\fixture.txt
'@
  [IO.File]::WriteAllText((Join-Path $fakeBin "npm.cmd"), $fakeNpm)
  $env:Path = "$fakeBin$([IO.Path]::PathSeparator)$env:Path"
  $env:FAKE_NPM_LOG = Join-Path $testRoot "npm.log"

  . (Join-Path $PSScriptRoot "../../run.ps1")
  $basicHelp = (Show-Help 6>&1 | Out-String)
  if ($basicHelp -notmatch 'help --advanced' -or $basicHelp -match 'cache \[status') {
    throw "Basic help did not keep maintenance commands in advanced help."
  }
  $advancedHelp = (Show-Help -Arguments @("--advanced") 6>&1 | Out-String)
  if ($advancedHelp -notmatch 'cache \[status') {
    throw "Advanced help omitted maintenance commands."
  }
  $invalidHelpRejected = $false
  try { Show-Help -Arguments @("unexpected") }
  catch { $invalidHelpRejected = $true }
  if (-not $invalidHelpRejected) { throw "Help accepted an unsupported option." }
  if ((Get-CommsAndroidTarget @()) -ne "aarch64" -or
      (Get-CommsAndroidTarget @("--target", "x86_64")) -ne "x86_64") {
    throw "Android APK target selection failed."
  }
  foreach ($invalidAndroidArguments in @(
      @("--target", "invalid"), @("--clean"), @("--target", "aarch64", "--release")
    )) {
    $rejected = $false
    try { Get-CommsAndroidTarget $invalidAndroidArguments | Out-Null }
    catch { $rejected = $true }
    if (-not $rejected) { throw "Android APK command accepted unsupported arguments." }
  }
  $originalClientRoot = $ClientRoot
  $ClientRoot = $fixtureClient

  $env:LOCALAPPDATA = Join-Path $testRoot "local-app-data"
  Remove-Item -LiteralPath "Env:COMMS_APP_STATE_ROOT" -ErrorAction SilentlyContinue
  $expectedStateRoot = [IO.Path]::GetFullPath(
    (Join-Path $env:LOCALAPPDATA "CommsApp/profiles")
  )
  if ((Get-CommsNativeStateRoot) -ne $expectedStateRoot) {
    throw "The Windows two-peer state root did not use persistent application data."
  }

  Install-NodeDependencies
  if (@(Get-Content -LiteralPath $env:FAKE_NPM_LOG).Count -ne 1) {
    throw "The clean install did not invoke npm exactly once."
  }
  Install-NodeDependencies
  $env:npm_config_offline = "true"
  Install-NodeDependencies
  Remove-Item -LiteralPath "Env:npm_config_offline" -ErrorAction SilentlyContinue
  if (@(Get-Content -LiteralPath $env:FAKE_NPM_LOG).Count -ne 1) {
    throw "Repeat or offline setup unexpectedly invoked npm."
  }

  [IO.File]::WriteAllText((Join-Path $fixtureClient "package-lock.json"), '{"name":"fixture","lockfileVersion":3,"packages":{"stale":{}}}')
  Install-NodeDependencies
  if (@(Get-Content -LiteralPath $env:FAKE_NPM_LOG).Count -ne 2) {
    throw "The stale lockfile did not refresh dependencies."
  }

  [IO.File]::WriteAllText((Join-Path $fixtureClient "package-lock.json"), '{"name":"fixture","lockfileVersion":3,"packages":{"failed":{}}}')
  $env:FAKE_NPM_FAIL = "1"
  $failedAsExpected = $false
  try {
    Install-NodeDependencies
  }
  catch {
    $failedAsExpected = $true
  }
  Remove-Item -LiteralPath "Env:FAKE_NPM_FAIL" -ErrorAction SilentlyContinue
  if (-not $failedAsExpected -or
      [IO.File]::ReadAllText((Join-Path $fixtureClient "node_modules/fixture.txt")).Trim() -ne "installed") {
    throw "A failed npm refresh did not preserve the usable dependency tree."
  }

  $expected = Get-NodeDependencyFingerprint
  [IO.File]::WriteAllText((Join-Path $fixtureClient "node_modules/.comms-lock-fingerprint"), "$expected`n")
  Move-Item -LiteralPath (Join-Path $fixtureClient "node_modules") -Destination (Join-Path $fixtureClient ".comms-node-modules-backup")
  $stage = Join-Path $fixtureClient ".comms-node-install"
  [IO.Directory]::CreateDirectory($stage) | Out-Null
  [IO.File]::WriteAllText((Join-Path $stage "owner.pid"), "2147483647`n")
  Install-NodeDependencies
  if (-not (Test-Path -LiteralPath (Join-Path $fixtureClient "node_modules") -PathType Container) -or
      (Test-Path -LiteralPath $stage) -or
      (Test-Path -LiteralPath (Join-Path $fixtureClient ".comms-node-modules-backup"))) {
    throw "The interrupted dependency swap did not recover cleanly."
  }

  Write-Host "Windows npm dependency setup recovery tests passed."
}
finally {
  if ($null -ne $originalClientRoot) { $ClientRoot = $originalClientRoot }
  $env:Path = $originalPath
  foreach ($name in @("FAKE_NPM_LOG", "FAKE_NPM_FAIL", "npm_config_offline")) {
    Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue
  }
  if ($null -eq $originalLocalAppData) {
    Remove-Item -LiteralPath "Env:LOCALAPPDATA" -ErrorAction SilentlyContinue
  }
  else {
    $env:LOCALAPPDATA = $originalLocalAppData
  }
  if ($null -eq $originalStateRoot) {
    Remove-Item -LiteralPath "Env:COMMS_APP_STATE_ROOT" -ErrorAction SilentlyContinue
  }
  else {
    $env:COMMS_APP_STATE_ROOT = $originalStateRoot
  }
  $resolvedTestRoot = [IO.Path]::GetFullPath($testRoot)
  if ($resolvedTestRoot.StartsWith($expectedPrefix, [StringComparison]::OrdinalIgnoreCase) -and
      (Test-Path -LiteralPath $resolvedTestRoot -PathType Container)) {
    $item = Get-Item -LiteralPath $resolvedTestRoot -Force -ErrorAction Stop
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw "Refusing linked Windows runner test directory: $resolvedTestRoot"
    }
    $linkedChild = Get-ChildItem -LiteralPath $resolvedTestRoot -Force -Recurse -ErrorAction Stop |
      Where-Object { ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 } |
      Select-Object -First 1
    if ($null -ne $linkedChild) {
      throw "Refusing Windows runner test tree containing a link: $($linkedChild.FullName)"
    }
    Remove-Item -LiteralPath $resolvedTestRoot -Recurse -Force -ErrorAction Stop
  }
}
