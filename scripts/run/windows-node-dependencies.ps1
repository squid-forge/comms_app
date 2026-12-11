function Get-NodeDependencyFingerprint {
  $fingerprintInputs = @(
    (Get-FileHash -LiteralPath (Join-Path $ClientRoot "package.json") -Algorithm SHA256).Hash.ToLowerInvariant(),
    (Get-FileHash -LiteralPath (Join-Path $ClientRoot "package-lock.json") -Algorithm SHA256).Hash.ToLowerInvariant(),
    (& node --version).Trim(),
    (& npm --version).Trim(),
    [Environment]::OSVersion.Platform.ToString(),
    [Environment]::GetEnvironmentVariable("PROCESSOR_ARCHITECTURE", "Process")
  )
  if ($LASTEXITCODE -ne 0) {
    throw "Could not inspect the npm toolchain version."
  }
  $sha256 = [Security.Cryptography.SHA256]::Create()
  try {
    $bytes = [Text.Encoding]::UTF8.GetBytes(($fingerprintInputs -join "`n"))
    return (($sha256.ComputeHash($bytes) | ForEach-Object { $_.ToString("x2") }) -join "")
  }
  finally {
    $sha256.Dispose()
  }
}

function Test-NodeDependenciesMatch {
  param([string]$Expected)

  $current = Join-Path $ClientRoot "node_modules"
  $stamp = Join-Path $current ".comms-lock-fingerprint"
  $hiddenLock = Join-Path $current ".package-lock.json"
  if (-not (Test-Path -LiteralPath $current -PathType Container) -or
      -not (Test-Path -LiteralPath $stamp -PathType Leaf) -or
      -not (Test-Path -LiteralPath $hiddenLock -PathType Leaf)) {
    return $false
  }
  $item = Get-Item -LiteralPath $current -Force -ErrorAction Stop
  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw "Refusing linked npm dependency path: $current"
  }
  foreach ($metadataPath in @($stamp, $hiddenLock)) {
    $metadataItem = Get-Item -LiteralPath $metadataPath -Force -ErrorAction Stop
    if (($metadataItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw "Refusing linked npm dependency metadata: $metadataPath"
    }
  }
  return ([IO.File]::ReadAllText($stamp).Trim() -eq $Expected)
}

function Remove-DependencyTransactionPath {
  param([string]$Path, [switch]$BestEffort)

  if (-not (Test-Path -LiteralPath $Path)) { return }
  $clientPrefix = $ClientRoot.TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
  $resolved = [IO.Path]::GetFullPath($Path)
  if (-not $resolved.StartsWith($clientPrefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing npm transaction path outside the client directory: $resolved"
  }
  $item = Get-Item -LiteralPath $resolved -Force -ErrorAction Stop
  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw "Refusing linked npm transaction path: $resolved"
  }
  $linkedChild = Get-ChildItem -LiteralPath $resolved -Force -Recurse -ErrorAction Stop |
    Where-Object { ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 } |
    Select-Object -First 1
  if ($null -ne $linkedChild) {
    throw "Refusing npm transaction tree containing a link: $($linkedChild.FullName)"
  }
  # Windows cannot delete a native module (for example a `.node` binding) while
  # a running process still has it mapped, and antivirus scans hold short-lived
  # handles on freshly written binaries. Retry transient locks before giving up.
  $lastError = $null
  for ($attempt = 1; $attempt -le 5; $attempt++) {
    try {
      Remove-Item -LiteralPath $resolved -Recurse -Force -ErrorAction Stop
      return
    }
    catch {
      $lastError = $_
      Start-Sleep -Milliseconds (250 * $attempt)
    }
  }
  $detail = $lastError.Exception.Message
  if ($BestEffort) {
    Write-Host "Could not remove $resolved yet: $detail"
    Write-Host "A running process is still using it; it will be removed on a later run."
    return
  }
  throw "Could not remove $resolved. Close running app, dev-server, and test processes, then retry. $detail"
}

function Move-NodeDependencyDirectory {
  param([string]$Source, [string]$Destination)
  # Renaming a directory fails while antivirus scans or editor tooling hold
  # handles on files inside it; those locks routinely clear within a few
  # seconds, so retry long enough to outlast a scan.
  for ($attempt = 1; ; $attempt++) {
    try {
      [IO.Directory]::Move($Source, $Destination)
      return
    }
    catch {
      if ($attempt -ge 8 -or (Test-Path -LiteralPath $Destination) -or
          -not (Test-Path -LiteralPath $Source -PathType Container)) {
        throw
      }
      Start-Sleep -Milliseconds (250 * $attempt)
    }
  }
}

function Get-NodeDependencyHolderHint {
  # Best-effort guidance for the most common holders of apps/client\node_modules
  # (language servers, dev servers, test runners, and leftover npm children).
  $candidates = @(Get-Process -ErrorAction SilentlyContinue |
    Where-Object { $_.ProcessName -match '^(node|npm|npx|esbuild|vite|tsc|tsserver)$' } |
    Select-Object -First 8 Id, ProcessName)
  if ($candidates.Count -eq 0) { return "" }
  $rows = ($candidates |
    ForEach-Object { "$($_.ProcessName) (pid $($_.Id))" }) -join ", "
  return "Processes that commonly hold the dependency tree open: $rows. " +
    "Close dev servers, test runners, and editor JS/TS tooling, then re-run."
}

function Test-StagedNodeDependenciesMatch {
  param([string]$Expected, [string]$Stage)

  $stagedModules = Join-Path $Stage "node_modules"
  $stamp = Join-Path $stagedModules ".comms-lock-fingerprint"
  $hiddenLock = Join-Path $stagedModules ".package-lock.json"
  return ((Test-Path -LiteralPath $hiddenLock -PathType Leaf) -and
    (Test-Path -LiteralPath $stamp -PathType Leaf) -and
    ([IO.File]::ReadAllText($stamp).Trim() -eq $Expected))
}

function Recover-NodeDependencyInstall {
  param([string]$Expected)

  $stage = Join-Path $ClientRoot ".comms-node-install"
  $backup = Join-Path $ClientRoot ".comms-node-modules-backup"
  $current = Join-Path $ClientRoot "node_modules"
  if (Test-Path -LiteralPath $backup -PathType Container) {
    if (Test-NodeDependenciesMatch $Expected) {
      Remove-DependencyTransactionPath $backup -BestEffort
    }
    else {
      Remove-DependencyTransactionPath $current
      Move-NodeDependencyDirectory $backup $current
      Write-Host "Recovered the previous npm dependency tree after an interrupted install."
    }
  }
  if (Test-Path -LiteralPath $stage -PathType Container) {
    $ownerPath = Join-Path $stage "owner.pid"
    $installProcessId = 0
    if (Test-Path -LiteralPath $ownerPath -PathType Leaf) {
      [void][int]::TryParse(([IO.File]::ReadAllText($ownerPath).Trim()), [ref]$installProcessId)
    }
    if ($installProcessId -gt 0 -and $installProcessId -ne $PID -and
        $null -ne (Get-Process -Id $installProcessId -ErrorAction SilentlyContinue)) {
      throw "Another npm dependency install is still running as process $installProcessId."
    }
    # A complete, fingerprint-matching staged tree is the expensive part of the
    # transaction: keep it so a failed swap can be retried without another npm
    # ci. Anything else is an interrupted stage and goes away.
    if ((Test-NodeDependenciesMatch $Expected) -or
        -not (Test-StagedNodeDependenciesMatch $Expected $stage)) {
      Remove-DependencyTransactionPath $stage
      Write-Host "Removed an incomplete npm dependency staging tree."
    }
  }
}

function Install-NodeDependencies {
  $expected = Get-NodeDependencyFingerprint
  $stage = Join-Path $ClientRoot ".comms-node-install"
  $backup = Join-Path $ClientRoot ".comms-node-modules-backup"
  $current = Join-Path $ClientRoot "node_modules"
  Recover-NodeDependencyInstall $expected
  if (Test-NodeDependenciesMatch $expected) {
    Write-Host "Exact npm dependencies already match package-lock.json; install skipped."
    return
  }

  $stagedModules = Join-Path $stage "node_modules"
  if (Test-StagedNodeDependenciesMatch $expected $stage) {
    # A previous run finished npm ci and failed only at the swap; reuse it.
    Write-Host "Reusing the staged npm dependency tree from an interrupted install."
    [IO.File]::WriteAllText((Join-Path $stage "owner.pid"), "$PID`n")
  }
  else {
    New-Item -ItemType Directory -Path $stage -ErrorAction Stop | Out-Null
    [IO.File]::WriteAllText((Join-Path $stage "owner.pid"), "$PID`n")
    Copy-Item -LiteralPath (Join-Path $ClientRoot "package.json") -Destination $stage -ErrorAction Stop
    Copy-Item -LiteralPath (Join-Path $ClientRoot "package-lock.json") -Destination $stage -ErrorAction Stop
    try {
      Invoke-Checked "npm" @("ci", "--no-audit", "--no-fund") $stage
      if (-not (Test-Path -LiteralPath (Join-Path $stagedModules ".package-lock.json") -PathType Leaf)) {
        throw "npm ci did not produce a complete dependency tree."
      }
      [IO.File]::WriteAllText((Join-Path $stagedModules ".comms-lock-fingerprint"), "$expected`n")
    }
    catch {
      Remove-DependencyTransactionPath $stage -BestEffort
      throw "npm ci failed; the previous dependency tree was preserved. $($_.Exception.Message)"
    }
  }

  # Activation: the staged tree replaces the live one. Keep the stage on
  # failure here — npm ci already succeeded, so the next run only retries
  # this swap.
  try {
    if (Test-Path -LiteralPath $current) {
      Move-NodeDependencyDirectory $current $backup
    }
    try {
      Move-NodeDependencyDirectory $stagedModules $current
    }
    catch {
      if ((Test-Path -LiteralPath $backup -PathType Container) -and
          -not (Test-Path -LiteralPath $current)) {
        Move-NodeDependencyDirectory $backup $current
      }
      throw
    }
    # The new tree is already live and fingerprinted at this point. Failure to
    # delete the superseded trees must not abort a successful install.
    Remove-DependencyTransactionPath $stage -BestEffort
    Remove-DependencyTransactionPath $backup -BestEffort
  }
  catch {
    $hint = Get-NodeDependencyHolderHint
    $detail = @(
      "Could not activate the staged dependency tree in apps/client/node_modules."
      "npm ci itself succeeded and the previous dependency tree was preserved."
      "Re-running will retry the staged tree without reinstalling."
      $_.Exception.Message
    )
    if ($hint) { $detail += $hint }
    throw ($detail -join " ")
  }
  Write-Host "Installed exact npm dependencies from apps/client/package-lock.json."
}
