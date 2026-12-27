<#
.SYNOPSIS
    Builds the UD3 firmware (TQFP) and the Fibernet firmware from the folders next to Teslaterm and puts the two
    files where Teslaterm's firmware update window opens its file dialog (Documents\Teslaterm\Firmware).

.DESCRIPTION
    Windows PowerShell 5.1 or newer. Needs PSoC Creator 4.3/4.4 (cyprjmgr.exe) for the UD3 and MPLAB X with XC32
    for the Fibernet. Nothing is committed, uploaded or flashed.

    UD3: the working tree (with all uncommitted changes) is mirrored into a build copy (default
    %TEMP%\tt-fw-build\UD3), and UD3_TQFP is built there in Release. The copy is used because the TQFP Release
    project has a post-build command that uploads and flashes a coil, and because PSoC Creator may have the
    original open. In the copy the post-build commands are removed. The copy is kept, so later runs only build what
    changed. The version header is written in the original (as PSoC Creator's pre-build step does) and kept in the
    copy, which has no git history.

    Fibernet: built in place with MPLAB X's make, after writing the makefiles again from
    nbproject\configurations.xml (so the version step is always in).

    Output: UD3_TQFP.cyacd and UD3-Fibernet.hex in the output folder.

.PARAMETER Only
    ud3 or fibernet: build just that one. Default: both.

.PARAMETER Clean
    Rebuild everything (UD3: throws the build copy away; Fibernet: make clean first).

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-firmware.ps1
#>
param(
    [ValidateSet('both', 'ud3', 'fibernet')][string]$Only = 'both',
    [switch]$Clean,
    [string]$UD3Dir,
    [string]$FibernetDir,
    [string]$OutDir,
    [string]$BuildDir = (Join-Path $env:TEMP 'tt-fw-build'),
    [string]$CyPrjMgr,
    [string]$MplabDir
)

$ErrorActionPreference = 'Stop'
$teslaterm = Split-Path -Parent $PSScriptRoot
$parent = Split-Path -Parent $teslaterm
if (-not $UD3Dir) { $UD3Dir = Join-Path $parent 'UD3' }
if (-not $FibernetDir) { $FibernetDir = Join-Path $parent 'UD3-Fibernet-Firmware' }
# The same folder as FIRMWARE_FOLDER in js/main/connection/firmware/FirmwareUpdater.ts
if (-not $OutDir) { $OutDir = Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Teslaterm\Firmware' }

function Fail([string]$text) {
    Write-Host "build-firmware: $text" -ForegroundColor Red
    exit 1
}

function Note([string]$text) {
    Write-Host "build-firmware: $text"
}

function Get-Hash([string]$path) {
    return (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
}

# Runs a program with its output in a log file; returns the exit code
function Invoke-Logged([string]$exe, [string[]]$arguments, [string]$log, [string]$workDir) {
    $old = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    Push-Location -LiteralPath $workDir
    try {
        & $exe @arguments *> $log
        return $LASTEXITCODE
    } finally {
        Pop-Location
        $ErrorActionPreference = $old
    }
}

function Show-Errors([string]$log) {
    Get-Content -LiteralPath $log | Select-String -Pattern 'error' | Select-Object -First 20 |
        ForEach-Object { Write-Host "  $($_.Line)" }
}

function Build-UD3 {
    if (-not (Test-Path -LiteralPath (Join-Path $UD3Dir 'UD31.cywrk'))) { Fail "no UD3 workspace in $UD3Dir (use -UD3Dir)." }
    if (-not $CyPrjMgr) {
        $found = Get-ChildItem -Path "${env:ProgramFiles(x86)}\Cypress\PSoC Creator\*\PSoC Creator\bin\cyprjmgr.exe" -ErrorAction SilentlyContinue |
            Sort-Object { [version]($_.FullName -replace '.*\\PSoC Creator\\([0-9.]+)\\.*', '$1') } -Descending |
            Select-Object -First 1
        if ($found) { $script:CyPrjMgr = $found.FullName }
    }
    if (-not $CyPrjMgr -or -not (Test-Path -LiteralPath $CyPrjMgr)) { Fail 'cyprjmgr.exe of PSoC Creator not found (use -CyPrjMgr).' }

    $copy = Join-Path $BuildDir 'UD3'
    if ($Clean -and (Test-Path -LiteralPath $copy)) { Remove-Item -LiteralPath $copy -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $copy | Out-Null

    # Version header from git, in the original (the copy has no git history)
    $gen = Join-Path $UD3Dir 'tools\version\gen_version.ps1'
    if (Test-Path -LiteralPath $gen) {
        & powershell -NoProfile -ExecutionPolicy Bypass -File $gen | ForEach-Object { Write-Host "  $_" }
    }

    # Mirror the sources. Left out: git, build output (the copy keeps its own, so it builds only what changed), the
    # upload script, and the project files, which are handled below.
    Note "UD3: copying the sources to $copy"
    $robo = @($UD3Dir, $copy, '/MIR', '/XD', '.git', 'CortexM3', 'codegentemp', 'Backup', 'wiki', '/XF', '*.cyprj',
        '*.cyprj.*', 'ftp.txt', 'version_gen.keep', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/R:1', '/W:1')
    & robocopy @robo | Out-Null
    if ($LASTEXITCODE -ge 8) { Fail "copying the UD3 sources failed (robocopy $LASTEXITCODE)." }
    [System.IO.File]::WriteAllText((Join-Path $copy 'common\ud3core\version_gen.keep'), "written by build-firmware.ps1`n")

    # Project files: copied only when the original changed (a new copy makes PSoC Creator build everything again),
    # and without their post-build commands (the TQFP Release one uploads and flashes a coil)
    $latin1 = [System.Text.Encoding]::GetEncoding(28591)
    foreach ($f in (Get-ChildItem -LiteralPath $UD3Dir -Recurse -Filter '*.cyprj' -File | Where-Object { $_.FullName -notlike '*\.git\*' -and $_.FullName -notlike '*\Backup\*' })) {
        $rel = $f.FullName.Substring($UD3Dir.TrimEnd('\').Length + 1)
        $dest = Join-Path $copy $rel
        $mark = "$dest.srchash"
        $hash = Get-Hash $f.FullName
        if ((Test-Path -LiteralPath $dest) -and (Test-Path -LiteralPath $mark) -and ((Get-Content -LiteralPath $mark -Raw).Trim() -eq $hash)) { continue }
        $text = [System.IO.File]::ReadAllText($f.FullName, $latin1)
        $text = [regex]::Replace($text, '(Post Build Commands" v=")[^"]+(")', '$1$2')
        if ([regex]::IsMatch($text, 'Post Build Commands" v="[^"]+"')) { Fail "a post-build command is left in $rel; not building." }
        New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null
        [System.IO.File]::WriteAllText($dest, $text, $latin1)
        [System.IO.File]::WriteAllText($mark, $hash)
    }

    $wrk = Join-Path $copy 'UD31.cywrk'
    $mode = if ($Clean) { '-rebuild' } else { '-build' }
    # The firmware needs the bootloader's .hex/.elf
    $ldr = Get-ChildItem -Path (Join-Path $copy 'UARTldr_TQFP.cydsn\CortexM3') -Recurse -Filter 'UARTldr_TQFP.hex' -File -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -like '*\Release\*' }
    $projects = @()
    if (-not $ldr) { $projects += 'UARTldr_TQFP' }
    $projects += 'UD3_TQFP'
    foreach ($p in $projects) {
        $log = Join-Path $BuildDir "build-$p.log"
        Note "UD3: building $p (Release), log $log"
        $code = Invoke-Logged $CyPrjMgr @('-wrk', $wrk, '-prj', $p, '-c', 'Release', $mode) $log $copy
        if ($code -ne 0) { Show-Errors $log; Fail "building $p failed (exit $code)." }
    }
    $built = Get-ChildItem -Path (Join-Path $copy 'UD3_TQFP.cydsn\CortexM3') -Recurse -Filter 'UD3_TQFP.cyacd' -File |
        Where-Object { $_.FullName -like '*\Release\*' } | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $built) { Fail 'the build wrote no UD3_TQFP.cyacd.' }
    Copy-Item -LiteralPath $built.FullName -Destination (Join-Path $OutDir 'UD3_TQFP.cyacd') -Force
    $genH = Join-Path $copy 'common\ud3core\version_gen.h'
    $version = ''
    if ((Test-Path -LiteralPath $genH) -and ((Get-Content -LiteralPath $genH -Raw) -match '#define UD3_FW_DESCRIPTION "([^"]*)"')) { $version = " ($($Matches[1]))" }
    Note "UD3: done$version -> $(Join-Path $OutDir 'UD3_TQFP.cyacd')"
}

function Build-Fibernet {
    if (-not (Test-Path -LiteralPath (Join-Path $FibernetDir 'nbproject\configurations.xml'))) { Fail "no Fibernet project in $FibernetDir (use -FibernetDir)." }
    if (-not $MplabDir) {
        $found = Get-ChildItem -Path "$env:ProgramFiles\Microchip\MPLABX" -Directory -ErrorAction SilentlyContinue |
            Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'gnuBins\GnuWin32\bin\make.exe') } |
            Sort-Object { [version]($_.Name -replace '^v', '') } -Descending | Select-Object -First 1
        if ($found) { $script:MplabDir = $found.FullName }
    }
    if (-not $MplabDir) { Fail 'MPLAB X not found under Program Files\Microchip\MPLABX (use -MplabDir).' }
    $gnuBin = Join-Path $MplabDir 'gnuBins\GnuWin32\bin'
    $make = Join-Path $gnuBin 'make.exe'
    $generator = Join-Path $MplabDir 'mplab_platform\bin\prjMakefilesGenerator.bat'
    $oldPath = $env:PATH
    $env:PATH = "$gnuBin;$env:PATH"
    try {
        $log = Join-Path $BuildDir 'build-Fibernet.log'
        Note 'Fibernet: writing the makefiles from the project configuration'
        $code = Invoke-Logged $generator @('-v', '.') (Join-Path $BuildDir 'build-Fibernet-makefiles.log') $FibernetDir
        if ($code -ne 0 -or -not (Test-Path -LiteralPath (Join-Path $FibernetDir 'nbproject\Makefile-default.mk'))) {
            Fail "writing the Fibernet makefiles failed (exit $code, log $(Join-Path $BuildDir 'build-Fibernet-makefiles.log'))."
        }
        $makeArgs = @('MAKE=make', '-f', 'nbproject/Makefile-default.mk', 'CONF=default')
        if ($Clean) { Invoke-Logged $make ($makeArgs + 'clean') $log $FibernetDir | Out-Null }
        Note "Fibernet: building, log $log"
        $code = Invoke-Logged $make ($makeArgs + 'build') $log $FibernetDir
        if ($code -ne 0) { Show-Errors $log; Fail "building the Fibernet firmware failed (exit $code)." }
    } finally {
        $env:PATH = $oldPath
    }
    # <folder>.production.hex is the application alone (what goes onto the SD card); .unified.hex has the bootloader too
    $hex = @(Get-ChildItem -Path (Join-Path $FibernetDir 'dist\default\production') -Filter '*.production.hex' -File |
        Where-Object { $_.Name -notlike '*.unified.hex' })
    if ($hex.Count -ne 1) { Fail "expected one *.production.hex in dist\default\production, found $($hex.Count)." }
    Copy-Item -LiteralPath $hex[0].FullName -Destination (Join-Path $OutDir 'UD3-Fibernet.hex') -Force
    Note "Fibernet: done -> $(Join-Path $OutDir 'UD3-Fibernet.hex')"
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
New-Item -ItemType Directory -Force -Path $BuildDir | Out-Null
$started = Get-Date
if ($Only -ne 'fibernet') { Build-UD3 }
if ($Only -ne 'ud3') { Build-Fibernet }
Note ("finished in {0:N0} s. Files are in $OutDir" -f ((Get-Date) - $started).TotalSeconds)
