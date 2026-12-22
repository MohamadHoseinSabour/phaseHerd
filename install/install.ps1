<#
.SYNOPSIS
    Idempotent Windows PowerShell bootstrap installer for PhaseHerd.
.DESCRIPTION
    Downloads a specific versioned PhaseHerd release archive from GitHub Releases,
    verifies its SHA-256 checksum against SHA256SUMS.txt, extracts it into
    %LOCALAPPDATA%\PhaseHerd\versions\<version>, creates a user-level CLI shim,
    and optionally runs `phaseherd doctor` and `phaseherd init` in the current project.

    Does NOT require GitHub CLI (gh), administrator privileges, or system-wide installs.
    Never overwrites user project source code, configs, SQLite databases, worktrees, or checkpoints.
.PARAMETER Version
    Release version tag to install (e.g., "1.0.0" or "v1.0.0").
.PARAMETER Repo
    GitHub repository in "owner/name" format (defaults to confirmed PhaseHerd repo).
.PARAMETER ArchivePath
    Optional local path to a release zip archive (for offline/test installation).
.PARAMETER ChecksumsPath
    Optional local path to SHA256SUMS.txt (used with -ArchivePath).
.PARAMETER InstallRoot
    Optional override for PhaseHerd installation root (defaults to %LOCALAPPDATA%\PhaseHerd).
.PARAMETER SkipInit
    Do not run `phaseherd init` after installing.
.PARAMETER SkipDoctor
    Do not run `phaseherd doctor` after installing.
.PARAMETER NonInteractive
    Run initialization without interactive prompts (requires -Preset or existing config).
.PARAMETER Preset
    Preset to pass to `phaseherd init` when -NonInteractive is set.
.PARAMETER Launch
    Auto-launch Herdr (with UTF-8 / Windows Terminal if available) and run `phaseherd start` after setup.
.PARAMETER DryRun
    Inspect prerequisites and print planned actions without writing files.
#>
[CmdletBinding()]
param(
    [string]$Version = "1.2.0",
    [string]$Repo = "MohamadHoseinSabour/phaseHerd",
    [string]$ArchivePath = "",
    [string]$ChecksumsPath = "",
    [string]$InstallRoot = "",
    [switch]$SkipInit,
    [switch]$SkipDoctor,
    [switch]$NonInteractive,
    [string]$Preset = "",
    [switch]$Launch,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
# Ensure TLS 1.2 for Windows PowerShell 5.1 when downloading from GitHub Releases.
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}

function Write-Step($Message) {
    Write-Host "[PhaseHerd] $Message" -ForegroundColor Cyan
}

function Write-WarnLine($Message) {
    Write-Host "[PhaseHerd] WARNING: $Message" -ForegroundColor Yellow
}

function Get-PrerequisiteStatus {
    $result = [ordered]@{
        NodeOk     = $false
        NodeVer    = ""
        GitOk      = $false
        GitVer     = ""
        HerdrOk    = $false
        OpenCodeOk = $false
        Primary    = @()
    }

    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if ($nodeCmd) {
        $ver = (& node -v 2>$null).Trim()
        $result.NodeVer = $ver
        if ($ver -match '^v(\d+)\.') {
            $result.NodeOk = ([int]$Matches[1] -ge 24)
        }
    }

    $gitCmd = Get-Command git -ErrorAction SilentlyContinue
    if ($gitCmd) {
        $result.GitOk = $true
        $result.GitVer = (& git --version 2>$null).Trim()
    }

    $result.HerdrOk = [bool](Get-Command herdr -ErrorAction SilentlyContinue)
    $result.OpenCodeOk = [bool](Get-Command opencode -ErrorAction SilentlyContinue)

    foreach ($p in @("codex", "agy", "claude")) {
        if (Get-Command $p -ErrorAction SilentlyContinue) {
            $result.Primary += $p
        }
    }
    return $result
}

$cleanVersion = $Version.TrimStart('v')
$tag = "v$cleanVersion"
$assetName = "phaseherd-$cleanVersion.zip"

if (-not $InstallRoot) {
    $InstallRoot = Join-Path $env:LOCALAPPDATA "PhaseHerd"
}
$versionsDir = Join-Path $InstallRoot "versions"
$targetDir = Join-Path $versionsDir $cleanVersion
$binDir = Join-Path $InstallRoot "bin"
$shimCmd = Join-Path $binDir "phaseherd.cmd"
$shimPs1 = Join-Path $binDir "phaseherd.ps1"
$projectDir = (Get-Location).Path

Write-Step "Checking environment prerequisites..."
$pre = Get-PrerequisiteStatus

if (-not $pre.NodeOk) {
    Write-Host ""
    Write-Host "Missing required runtime: Node.js 24+ (found: $(if ($pre.NodeVer) { $pre.NodeVer } else { 'not installed' }))." -ForegroundColor Red
    Write-Host "Install Node.js 24 LTS from https://nodejs.org/ and re-run this installer." -ForegroundColor Red
    Write-Host "This installer never installs system-wide software automatically." -ForegroundColor Yellow
    exit 2
}

Write-Step "Node.js $($pre.NodeVer) detected."
if (-not $pre.GitOk) { Write-WarnLine "Git not found on PATH. Install from https://git-scm.com/" }
if (-not $pre.HerdrOk) { Write-WarnLine "Herdr not found on PATH. Install from https://herdr.dev" }
if (-not $pre.OpenCodeOk) { Write-WarnLine "OpenCode not found on PATH. Install from https://opencode.ai" }
if ($pre.Primary.Count -eq 0) {
    Write-WarnLine "No primary agent CLI detected (codex, agy, or claude). Install at least one."
}

if ($DryRun) {
    Write-Step "DRY RUN: would install $assetName ($tag) into $targetDir"
    Write-Step "DRY RUN: would create shims at $shimCmd and $shimPs1"
    Write-Step "DRY RUN: existing configs, SQLite databases, worktrees, and checkpoints remain untouched."
    exit 0
}

$tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("phaseherd-install-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tempDir -Force | Out-Null

try {
    $zipFile = ""
    $sumFile = ""

    if ($ArchivePath) {
        if (-not (Test-Path $ArchivePath)) { throw "Local archive not found: $ArchivePath" }
        $zipFile = (Resolve-Path $ArchivePath).Path
        if ($ChecksumsPath) {
            if (-not (Test-Path $ChecksumsPath)) { throw "Checksums file not found: $ChecksumsPath" }
            $sumFile = (Resolve-Path $ChecksumsPath).Path
        } else {
            throw "Refusing to install without checksum verification. Provide -ChecksumsPath pointing to SHA256SUMS.txt."
        }
    } else {
        $baseUrl = "https://github.com/$Repo/releases/download/$tag"
        $zipFile = Join-Path $tempDir $assetName
        $sumFile = Join-Path $tempDir "SHA256SUMS.txt"
        Write-Step "Downloading $baseUrl/$assetName ..."
        Invoke-WebRequest -Uri "$baseUrl/$assetName" -OutFile $zipFile -UseBasicParsing
        Write-Step "Downloading $baseUrl/SHA256SUMS.txt ..."
        Invoke-WebRequest -Uri "$baseUrl/SHA256SUMS.txt" -OutFile $sumFile -UseBasicParsing
    }

    # Verify SHA-256 checksum
    $fileNameToMatch = [System.IO.Path]::GetFileName($zipFile)
    $expectedHash = ""
    foreach ($line in (Get-Content -Path $sumFile -Encoding UTF8)) {
        if ($line -match '^([a-fA-F0-9]{64})\s+\*?(.+)$') {
            if ($Matches[2].Trim() -eq $fileNameToMatch -or $Matches[2].Trim() -eq $assetName) {
                $expectedHash = $Matches[1].ToLowerInvariant()
                break
            }
        }
    }
    if (-not $expectedHash) {
        throw "No SHA-256 entry for '$fileNameToMatch' found in $sumFile"
    }
    $actualHash = (Get-FileHash -Path $zipFile -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne $expectedHash) {
        throw "SHA-256 verification FAILED for $fileNameToMatch (expected $expectedHash, got $actualHash). Aborting install."
    }
    Write-Step "SHA-256 checksum verified."

    # Extract to temp staging folder then move into versioned dir (idempotent upgrade)
    $stageDir = Join-Path $tempDir "stage"
    Expand-Archive -Path $zipFile -DestinationPath $stageDir -Force

    # Handle archives that wrap contents inside a single top-level directory
    $entries = @(Get-ChildItem -Path $stageDir)
    $payloadDir = $stageDir
    if ($entries.Count -eq 1 -and $entries[0].PSIsContainer -and (Test-Path (Join-Path $entries[0].FullName "bin\phaseherd.mjs"))) {
        $payloadDir = $entries[0].FullName
    }
    if (-not (Test-Path (Join-Path $payloadDir "bin\phaseherd.mjs"))) {
        throw "Invalid PhaseHerd archive: missing bin\phaseherd.mjs"
    }

    New-Item -ItemType Directory -Path $versionsDir -Force | Out-Null
    New-Item -ItemType Directory -Path $binDir -Force | Out-Null

    $backupDir = ""
    if (Test-Path $targetDir) {
        Write-Step "Version $cleanVersion already exists at $targetDir; staging backup before refreshing files (user data untouched)."
        $backupDir = "$targetDir.bak-" + [System.Guid]::NewGuid().ToString("N").Substring(0, 8)
        Move-Item -Path $targetDir -Destination $backupDir
    }
    try {
        Move-Item -Path $payloadDir -Destination $targetDir
        if ($backupDir -and (Test-Path $backupDir)) {
            Remove-Item -Path $backupDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    } catch {
        if ($backupDir -and (Test-Path $backupDir) -and -not (Test-Path $targetDir)) {
            Move-Item -Path $backupDir -Destination $targetDir
        }
        throw
    }

    # Create user-level CLI shims pointing to the installed version
    $entryScript = Join-Path $targetDir "bin\phaseherd.mjs"
    Set-Content -Path $shimCmd -Encoding ASCII -Value "@echo off`r`nnode `"$entryScript`" %*`r`nexit /b %ERRORLEVEL%`r`n"
    Set-Content -Path $shimPs1 -Encoding UTF8 -Value "& node `"$entryScript`" @args`r`nexit `$LASTEXITCODE`r`n"

    # Persist current version pointer without touching project state
    $activeMeta = @{ version = $cleanVersion; installDir = $targetDir; installedAt = (Get-Date).ToUniversalTime().ToString("o") } | ConvertTo-Json
    Set-Content -Path (Join-Path $InstallRoot "current-version.json") -Encoding UTF8 -Value $activeMeta

    # Add user bin dir to User PATH (never requires admin, never duplicates)
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $pathParts = @()
    if ($userPath) { $pathParts = $userPath -split ';' | Where-Object { $_ } }
    if ($pathParts -notcontains $binDir) {
        $newPath = ($pathParts + $binDir) -join ';'
        [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
        $env:Path = "$binDir;$env:Path"
        Write-Step "Added $binDir to your user PATH."
    }

    Write-Step "Installed PhaseHerd v$cleanVersion to $targetDir"

    if (-not $SkipDoctor) {
        Write-Step "Running phaseherd doctor..."
        & node $entryScript doctor --project $projectDir
    }

    if (-not $SkipInit) {
        Write-Step "Initializing PhaseHerd in $projectDir..."
        $initArgs = @($entryScript, "init", "--project", $projectDir)
        if ($NonInteractive) { $initArgs += "--non-interactive" }
        if ($Preset) { $initArgs += @("--preset", $Preset) }
        & node @initArgs
    }

    if ($Launch) {
        if (-not $pre.HerdrOk) {
            Write-WarnLine "Cannot auto-launch Herdr because 'herdr' is not installed on PATH. Install from https://herdr.dev"
        } else {
            Write-Step "Launching PhaseHerd (auto-starts Herdr with UTF-8 if not already running)..."
            & node $entryScript start --project $projectDir
            exit $LASTEXITCODE
        }
    }

    Write-Step "Done. Open a new terminal (or use $shimCmd) and run 'phaseherd launch' to auto-start Herdr + PhaseHerd."
} finally {
    if (Test-Path $tempDir) {
        Remove-Item -Path $tempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
