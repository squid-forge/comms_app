param(
  [Parameter(Mandatory = $true)][string]$TestExecutable,
  [Parameter(Mandatory = $true)][string]$Report
)

$ErrorActionPreference = "Stop"
$test = "web::outbound_consent::tests::sustained_selected_destination_transfer_64_mib"
$executable = (Resolve-Path -LiteralPath $TestExecutable).Path
$reportPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Report)
if (Test-Path -LiteralPath $reportPath) { throw "The report already exists." }

$info = New-Object Diagnostics.ProcessStartInfo
$info.FileName = $executable
$info.Arguments = "--exact $test --ignored --nocapture --test-threads=1"
$info.UseShellExecute = $false
$info.CreateNoWindow = $true
$info.RedirectStandardOutput = $true
$info.RedirectStandardError = $true
$clock = [Diagnostics.Stopwatch]::StartNew()
$process = [Diagnostics.Process]::Start($info)
try {
  $stdout = $process.StandardOutput.ReadToEndAsync()
  $stderr = $process.StandardError.ReadToEndAsync()
  $samples = New-Object 'Collections.Generic.List[object]'
  while (!$process.HasExited) {
    if ($clock.Elapsed.TotalSeconds -gt 180) { throw "The transfer fixture timed out." }
    try {
      $process.Refresh()
      $bytes = $process.WorkingSet64
      if ($bytes -gt 0) {
        $samples.Add([pscustomobject]@{ ms = $clock.ElapsedMilliseconds; workingSetBytes = $bytes })
      }
    } catch {
      if (!$process.HasExited) { throw }
    }
    Start-Sleep -Milliseconds 100
  }
  $output = $stdout.GetAwaiter().GetResult()
  $errors = $stderr.GetAwaiter().GetResult()
  if ($process.ExitCode -ne 0) { throw "Transfer fixture failed.$([Environment]::NewLine)$output$errors" }
  if ($output -notmatch 'verified transfer: (67108864) bytes across (64) batches in (\d+) ms' -or $samples.Count -lt 100) {
    throw "The fixture did not confirm a complete, sampled transfer."
  }
  $reportData = [ordered]@{
    schema = 1
    capturedAt = [DateTime]::UtcNow.ToString("o")
    workload = "two temporary Rust peers over authenticated loopback QUIC, encrypted staging and verified download"
    testExecutableSha256 = (Get-FileHash -LiteralPath $executable -Algorithm SHA256).Hash
    transferredBytes = [long]$Matches[1]
    batches = [int]$Matches[2]
    transferElapsedMs = [long]$Matches[3]
    intervalTargetMs = 100
    peakWorkingSetBytes = [long]($samples | Measure-Object workingSetBytes -Maximum).Maximum
    samples = $samples.ToArray()
  }
  [IO.File]::WriteAllText($reportPath, ($reportData | ConvertTo-Json -Depth 5))
  Write-Output ("Verified {0:N0} bytes in {1:N0} ms. Two-peer backend peak: {2:N0} bytes." -f $reportData.transferredBytes, $reportData.transferElapsedMs, $reportData.peakWorkingSetBytes)
} finally {
  if (!$process.HasExited) {
    Stop-Process -InputObject $process -ErrorAction SilentlyContinue
  }
  $process.Dispose()
}
