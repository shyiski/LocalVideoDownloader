$ErrorActionPreference = "Stop"

$HostName = "com.local.video_downloader"
$InstallDir = Join-Path $env:USERPROFILE "LocalVideoDownloader"

$RegPaths = @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
    "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName"
)

foreach ($regPath in $RegPaths) {
    if (Test-Path $regPath) {
        Remove-Item -Path $regPath -Recurse -Force
        Write-Host "Removed Registry key: $regPath"
    }
}

if (Test-Path $InstallDir) {
    Remove-Item -Path $InstallDir -Recurse -Force
    Write-Host "Removed host directory: $InstallDir"
}

Write-Host "Local host completely uninstalled."
