$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$HostName = "com.local.video_downloader"
$InstallDir = Join-Path $env:USERPROFILE "LocalVideoDownloader"
$ManifestPath = Join-Path $ScriptDir "extension\manifest.json"
$HostSrc = Join-Path $ScriptDir "host\host.py"
$HostDst = Join-Path $InstallDir "host.py"
$RunnerDst = Join-Path $InstallDir "run_host.cmd"
$JsonDst = Join-Path $InstallDir "$HostName.json"

function Refresh-EnvPath {
    $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $env:Path = "$machinePath;$userPath"
}

function Find-Python {
    foreach ($cmd in @("python", "python3")) {
        $found = Get-Command $cmd -ErrorAction SilentlyContinue
        if ($found -and $found.Source -notlike "*WindowsApps*") {
            return $found.Source
        }
    }
    $pyLauncher = Get-Command "py" -ErrorAction SilentlyContinue
    if ($pyLauncher) {
        $resolved = & $pyLauncher.Source -3 -c "import sys; print(sys.executable)" 2>$null
        if ($LASTEXITCODE -eq 0 -and $resolved) {
            return $resolved.Trim()
        }
    }
    $candidates = @(
        (Join-Path $env:LocalAppData "Programs\Python\Python3*\python.exe"),
        "C:\Python3*\python.exe",
        "C:\Program Files\Python3*\python.exe"
    )
    foreach ($pattern in $candidates) {
        $match = Get-Item $pattern -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -First 1
        if ($match) { return $match.FullName }
    }
    return $null
}

function Find-FFmpeg {
    $found = Get-Command "ffmpeg" -ErrorAction SilentlyContinue
    if ($found) { return $found.Source }

    $directPaths = @(
        "C:\ffmpeg\bin\ffmpeg.exe",
        (Join-Path $env:USERPROFILE "scoop\shims\ffmpeg.exe"),
        "C:\ProgramData\chocolatey\bin\ffmpeg.exe"
    )
    foreach ($p in $directPaths) {
        if (Test-Path $p) { return $p }
    }

    $wingetPattern = Join-Path $env:LocalAppData "Microsoft\WinGet\Packages\Gyan.FFmpeg*\*\bin\ffmpeg.exe"
    $wingetMatch = Get-Item $wingetPattern -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($wingetMatch) { return $wingetMatch.FullName }

    return $null
}

function Install-MissingPackage {
    param(
        [string]$DisplayName,
        [string]$WingetId,
        [string]$ChocoPkg,
        [string]$ScoopPkg
    )
    Write-Host "==> $DisplayName not found. Attempting automatic installation..."
    if (Get-Command "winget" -ErrorAction SilentlyContinue) {
        & winget install --id $WingetId -e --accept-package-agreements --accept-source-agreements
        Refresh-EnvPath
        return
    }
    if (Get-Command "choco" -ErrorAction SilentlyContinue) {
        & choco install $ChocoPkg -y
        Refresh-EnvPath
        return
    }
    if (Get-Command "scoop" -ErrorAction SilentlyContinue) {
        & scoop install $ScoopPkg
        Refresh-EnvPath
        return
    }
    Write-Warning "No package manager (winget, choco, scoop) found to install $DisplayName automatically."
}

$PythonExe = Find-Python
if (-not $PythonExe) {
    Install-MissingPackage -DisplayName "Python 3" -WingetId "Python.Python.3.12" -ChocoPkg "python" -ScoopPkg "python"
    $PythonExe = Find-Python
}
if (-not $PythonExe) {
    throw "Python 3 could not be found. Please install Python 3 from https://www.python.org/downloads/ and re-run."
}

$FFmpegExe = Find-FFmpeg
if (-not $FFmpegExe) {
    Install-MissingPackage -DisplayName "FFmpeg" -WingetId "Gyan.FFmpeg" -ChocoPkg "ffmpeg" -ScoopPkg "ffmpeg"
    $FFmpegExe = Find-FFmpeg
}
if (-not $FFmpegExe) {
    Write-Warning "FFmpeg could not be found. Direct downloads will work, but HLS/DASH muxing requires FFmpeg."
    $FFmpegExe = "ffmpeg.exe"
}

Write-Host "==> Using Python: $PythonExe"
Write-Host "==> Using FFmpeg: $FFmpegExe"
Write-Host "==> Installing local host to $InstallDir"

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
Copy-Item -Force $HostSrc $HostDst

if ($FFmpegExe -ne "ffmpeg.exe") {
    $hostText = [System.IO.File]::ReadAllText($HostDst)
    $escapedFf = $FFmpegExe.Replace("\", "\\")
    $hostText = $hostText.Replace('DEFAULT_FFMPEG = "/usr/local/bin/ffmpeg"', "DEFAULT_FFMPEG = `"$escapedFf`"")
    [System.IO.File]::WriteAllText($HostDst, $hostText, (New-Object System.Text.UTF8Encoding $false))
}

$runnerBody = "@echo off`r`n`"$PythonExe`" `"%~dp0host.py`" %*`r`n"
[System.IO.File]::WriteAllText($RunnerDst, $runnerBody, [System.Text.Encoding]::ASCII)

$manifestJson = Get-Content -Raw -Encoding UTF8 $ManifestPath | ConvertFrom-Json
$keyB64 = $manifestJson.key
if (-not $keyB64) {
    throw "Missing 'key' field in extension\manifest.json"
}

$derBytes = [Convert]::FromBase64String($keyB64)
$sha = [System.Security.Cryptography.SHA256]::Create()
$hash = $sha.ComputeHash($derBytes)
$sb = New-Object System.Text.StringBuilder
for ($i = 0; $i -lt 16; $i++) {
    $b = $hash[$i]
    $hi = ($b -shr 4) -band 0x0F
    $lo = $b -band 0x0F
    [void]$sb.Append([char]([int][char]'a' + $hi))
    [void]$sb.Append([char]([int][char]'a' + $lo))
}
$ExtId = $sb.ToString()
Write-Host "==> Extension ID: $ExtId"

$hostManifest = @{
    name = $HostName
    description = "Local Video Downloader native host"
    path = $RunnerDst
    type = "stdio"
    allowed_origins = @("chrome-extension://$ExtId/")
} | ConvertTo-Json -Depth 4

[System.IO.File]::WriteAllText($JsonDst, $hostManifest, (New-Object System.Text.UTF8Encoding $false))
Write-Host "==> Wrote Native Messaging manifest: $JsonDst"

$RegPaths = @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
    "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName"
)

foreach ($regPath in $RegPaths) {
    New-Item -Path $regPath -Force | Out-Null
    Set-ItemProperty -Path $regPath -Name "(default)" -Value $JsonDst
    Write-Host "==> Registered Windows Registry key: $regPath"
}

Write-Host ""
Write-Host "Done!"
Write-Host "1. Installed host: $RunnerDst"
Write-Host "2. Open brave://extensions (or chrome://extensions / edge://extensions)"
Write-Host "3. Enable 'Developer mode'"
Write-Host "4. Click 'Load unpacked' and select:"
Write-Host "   $(Join-Path $ScriptDir 'extension')"
Write-Host "5. Verify extension ID matches: $ExtId"
