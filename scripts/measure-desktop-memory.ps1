param(
  [Parameter(Mandatory = $true)][string]$PackageDirectory,
  [Parameter(Mandatory = $true)][string]$ChromiumExecutable,
  [Parameter(Mandatory = $true)][string]$Report,
  [Alias("IdleSeconds")][ValidateRange(5, 180)][int]$SampleSeconds = 15,
  [ValidateRange(1, 4)][int]$Tabs = 1
)

$ErrorActionPreference = "Stop"
$repository = Split-Path -Parent $PSScriptRoot
$package = (Resolve-Path -LiteralPath $PackageDirectory).Path
$backendPath = (Resolve-Path -LiteralPath (Join-Path $package "Secure Comms.exe")).Path
$browserPath = (Resolve-Path -LiteralPath $ChromiumExecutable).Path
$browserDirectory = (Split-Path -Parent $browserPath).TrimEnd('\') + '\'
$browserName = [IO.Path]::GetFileNameWithoutExtension($browserPath)
$reportPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Report)
if (Test-Path -LiteralPath $reportPath) { throw "The report already exists." }

function Read-BrowserProcesses {
  Get-Process -Name "$browserName*" -ErrorAction SilentlyContinue | Where-Object {
    $processPath = $_.Path
    $processPath -and $processPath.StartsWith($browserDirectory, [StringComparison]::OrdinalIgnoreCase)
  }
}

function Start-MeasurementProcess($executable, $directory, $arguments, $variables, $readOutput = $false, $writeInput = $false) {
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.FileName = $executable
  $info.WorkingDirectory = $directory
  $info.Arguments = $arguments
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.RedirectStandardOutput = $readOutput
  $info.RedirectStandardInput = $writeInput
  foreach ($name in @($info.EnvironmentVariables.Keys)) {
    if ($name.StartsWith("COMMS_APP_", [StringComparison]::OrdinalIgnoreCase) -or
        $name -in @("DEBUG", "PWDEBUG")) {
      $info.EnvironmentVariables.Remove($name)
    }
  }
  foreach ($name in $variables.Keys) { $info.EnvironmentVariables[$name] = $variables[$name] }
  [Diagnostics.Process]::Start($info)
}

if (@(Read-BrowserProcesses).Count) {
  throw "Close instances running this Chromium executable before measuring."
}
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$runsDirectory = [IO.Path]::GetFullPath((Join-Path $repository ".cache\memory-runs"))
$runDirectory = Join-Path $runsDirectory ([Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $runDirectory | Out-Null
$backend = $null
$driver = $null
$stopPath = Join-Path $runDirectory "stop"
$readyPath = Join-Path $runDirectory "ready"
$failedPath = Join-Path $runDirectory "failed"
try {
  $launcher = Join-Path $runDirectory "measurement-launcher.exe"
  rustc --edition=2024 (Join-Path $PSScriptRoot "memory-browser-launcher.rs") -o $launcher
  if ($LASTEXITCODE -ne 0) { throw "Could not build the measurement browser launcher." }
  $tempDirectory = Join-Path $runDirectory "temporary"
  $privateData = Join-Path $runDirectory "local-app-data"
  New-Item -ItemType Directory -Path $tempDirectory,$privateData | Out-Null
  $clock = [Diagnostics.Stopwatch]::StartNew()
  $backend = Start-MeasurementProcess $backendPath $package (
    '--no-diagnostics --browser-executable "{0}"' -f $launcher
  ) @{ TEMP = $tempDirectory; TMP = $tempDirectory; LOCALAPPDATA = $privateData } $true
  $readLine = $backend.StandardOutput.ReadLineAsync()
  $temporary = $false
  $forwarded = $false
  $driver = Start-MeasurementProcess $node $repository '"scripts\measure-desktop-memory.mjs"' @{
    SECURE_COMMS_MEASUREMENT_RUN = $runDirectory
    SECURE_COMMS_MEASUREMENT_CHROME = $browserPath
    SECURE_COMMS_MEASUREMENT_TABS = [string]$Tabs
  } $false $true

  $reads = New-Object 'Collections.Generic.List[object]'
  $steadyStart = $null
  $steadyPhase = if ($Tabs -eq 1) { "idle" } else { "activeRead" }
  while ($clock.Elapsed.TotalSeconds -lt (100 + $SampleSeconds)) {
    if ($backend.HasExited) { throw "The packaged backend exited before sampling finished." }
    if ($driver.HasExited) {
      if (Test-Path -LiteralPath $failedPath) {
        throw "Memory capture failed while $(Get-Content -LiteralPath $failedPath -Raw)."
      }
      throw "The browser driver exited during sampling with code $($driver.ExitCode)."
    }
    while ($readLine.IsCompleted) {
      $line = $readLine.GetAwaiter().GetResult()
      if ($null -eq $line) { throw "The startup output closed before sampling finished." }
      if ($line -eq "  Session: temporary; ends when the local service stops") { $temporary = $true }
      if (!$forwarded -and $line.StartsWith("secure-comms-measurement=")) {
        if (!$temporary) { throw "The package did not start in temporary mode." }
        if (@(Get-ChildItem -LiteralPath $tempDirectory -Directory -Filter "secure-comms-session-*").Count -ne 1) {
          throw "The temporary session cache was not created in the isolated test directory."
        }
        $driver.StandardInput.WriteLine($line.Substring("secure-comms-measurement=".Length))
        $driver.StandardInput.Close()
        $forwarded = $true
      }
      $readLine = $backend.StandardOutput.ReadLineAsync()
    }
    if ($null -eq $steadyStart -and (Test-Path -LiteralPath $readyPath)) {
      $steadyStart = $clock.ElapsedMilliseconds
    }

    $backend.Refresh()
    $browser = @(Read-BrowserProcesses)
    [long]$browserBytes = 0
    foreach ($process in $browser) { $browserBytes += $process.WorkingSet64 }
    [long]$backendBytes = $backend.WorkingSet64
    $reads.Add([pscustomobject]@{
      ms = $clock.ElapsedMilliseconds
      phase = if ($null -eq $steadyStart) { "startup" } else { $steadyPhase }
      processes = 1 + $browser.Count
      backendBytes = $backendBytes
      browserBytes = $browserBytes
      totalBytes = $backendBytes + $browserBytes
    })
    if ($null -ne $steadyStart -and ($clock.ElapsedMilliseconds - $steadyStart) -ge $SampleSeconds * 1000) { break }
    Start-Sleep -Milliseconds 200
  }

  if ($null -eq $steadyStart -or ($clock.ElapsedMilliseconds - $steadyStart) -lt $SampleSeconds * 1000 -or
      @($reads | Where-Object { $_.phase -eq $steadyPhase -and $_.processes -ge 3 }).Count -lt 5) {
    throw "The authenticated UI and its Chromium processes could not be confirmed."
  }
  New-Item -ItemType File -Path $stopPath | Out-Null
  if (!$driver.WaitForExit(12000) -or $driver.ExitCode -ne 0) {
    throw "The browser driver could not close the isolated renderer."
  }
  if (!$backend.WaitForExit(12000) -or $backend.ExitCode -ne 0) {
    throw "The packaged backend did not stop after ending the temporary session."
  }
  if (@(Get-ChildItem -LiteralPath $tempDirectory -Directory -Filter "secure-comms-session-*").Count) {
    throw "Ending the session left a temporary receive cache."
  }
  if (Test-Path -LiteralPath (Join-Path $privateData "CommsApp")) {
    throw "The measurement created an application profile."
  }
  $peak = $reads | Sort-Object totalBytes -Descending | Select-Object -First 1
  $steadyPeak = $reads | Where-Object phase -eq $steadyPhase | Sort-Object totalBytes -Descending | Select-Object -First 1
  $authenticatedReads = if ($Tabs -eq 1) { 0 } else {
    [int](Get-Content -LiteralPath (Join-Path $runDirectory "requests") -Raw)
  }
  if ($Tabs -gt 1 -and $authenticatedReads -lt $Tabs * 3) {
    throw "The browser did not complete an authenticated read from each tab."
  }
  $frontend = Get-Content -LiteralPath (Join-Path $runDirectory "app-page-memory.json") -Raw | ConvertFrom-Json
  if ($frontend.samples -lt 3 -or @($frontend.peaks).Count -ne 1) {
    throw "App page memory samples are incomplete."
  }
  $peakBackend = ($reads | Measure-Object -Property backendBytes -Maximum).Maximum
  $appMemoryCeiling = 1000000000
  $appMemoryPeak = $peakBackend + $frontend.peaks[0].totalBytes
  $output = [ordered]@{
    schema = 4
    capturedAt = [DateTime]::UtcNow.ToString("o")
    workload = if ($Tabs -eq 1) {
      "packaged Windows single-tab authenticated startup and idle"
    } else {
      "packaged Windows multi-tab authenticated settings, history and file-index reads"
    }
    profile = "default temporary session"
    cleanSessionEnd = $true
    renderer = "isolated Chromium headless with Playwright's default sandbox setting"
    metric = "sum of sampled backend working-set and app-page memory peaks"
    processDiagnostic = "sampled process working sets; shared pages may be counted more than once"
    binarySha256 = (Get-FileHash -LiteralPath $backendPath -Algorithm SHA256).Hash
    browserVersion = [Diagnostics.FileVersionInfo]::GetVersionInfo($browserPath).ProductVersion
    sampleIntervalTargetMs = 200
    tabs = $Tabs
    steadyPhase = $steadyPhase
    sampledSeconds = $SampleSeconds
    authenticatedReads = $authenticatedReads
    appMemory = [ordered]@{
      ceilingBytes = $appMemoryCeiling
      backendPeakBytes = $peakBackend
      pageMemory = $frontend
      peakBytes = $appMemoryPeak
      passed = $appMemoryPeak -lt $appMemoryCeiling
    }
    peak = $peak
    steadyPeak = $steadyPeak
    samples = $reads.ToArray()
  }
  [IO.File]::WriteAllText($reportPath, ($output | ConvertTo-Json -Depth 5))
  Write-Output ("App memory peak: {0:N0} bytes. Total process peak: {1:N0} bytes. Authenticated reads: {2}." -f $appMemoryPeak, $peak.totalBytes, $authenticatedReads)
  if (!$output.appMemory.passed) {
    throw "The measured app workload reached the 1 GB ceiling."
  }
} finally {
  if ($driver -and !$driver.HasExited) {
    if (!(Test-Path -LiteralPath $stopPath)) { New-Item -ItemType File -Path $stopPath | Out-Null }
    if (!$forwarded) { $driver.StandardInput.Close() }
    if (!$driver.WaitForExit(12000)) {
      Stop-Process -InputObject $driver -ErrorAction SilentlyContinue
      $driver.WaitForExit(5000) | Out-Null
    }
  }
  if ($backend -and !$backend.HasExited) {
    Stop-Process -InputObject $backend -ErrorAction SilentlyContinue
    $backend.WaitForExit(5000) | Out-Null
  }
  $resolved = (Resolve-Path -LiteralPath $runDirectory).Path
  $ownedProcessesStopped = (!$driver -or $driver.HasExited) -and (!$backend -or $backend.HasExited)
  if ($ownedProcessesStopped -and $resolved.StartsWith($runsDirectory.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) {
    Remove-Item -LiteralPath $resolved -Recurse -Force
  }
}
