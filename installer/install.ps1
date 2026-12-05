param(
    [ValidateSet("install", "uninstall")]
    [string]$Action = "install"
)

$ErrorActionPreference = "Stop"

$DistDir = Join-Path $PSScriptRoot "dist"
$PatcherJs = Join-Path $DistDir "patcher.js"
if ($Action -eq "install" -and -not (Test-Path $PatcherJs)) {
    Write-Error "Missing '$PatcherJs'. Make sure you extracted the full release zip before running install."
}

$InstallerDir = Join-Path $DistDir "Installer"
$InstallerExe = Join-Path $InstallerDir "VencordInstallerCli.exe"
$DownloadUrl = "https://github.com/Vencord/Installer/releases/latest/download/VencordInstallerCli.exe"

if (-not (Test-Path $InstallerExe)) {
    New-Item -ItemType Directory -Path $InstallerDir -Force | Out-Null
    Write-Host "Downloading official VencordInstallerCli.exe..." -ForegroundColor Cyan
    Invoke-WebRequest -Uri $DownloadUrl -OutFile $InstallerExe -UseBasicParsing
}

Write-Host ""
if ($Action -eq "install") {
    Write-Host "IMPORTANT: Keep this folder here after installing ($PSScriptRoot)." -ForegroundColor Yellow
    Write-Host "Discord loads Vencord + AnalyseBehavior directly from '$DistDir'." -ForegroundColor Yellow
    Write-Host ""
}

$env:VENCORD_USER_DATA_DIR = $PSScriptRoot
$env:VENCORD_DEV_INSTALL = "1"

$flag = if ($Action -eq "uninstall") { "--uninstall" } else { "--install" }
& $InstallerExe $flag

if ($LASTEXITCODE -ne 0) {
    throw "VencordInstallerCli.exe exited with code $LASTEXITCODE"
}

Write-Host ""
if ($Action -eq "install") {
    Write-Host "Done! Completely restart Discord, then enable 'AnalyseBehavior' in Settings -> Vencord -> Plugins." -ForegroundColor Green
} else {
    Write-Host "Uninstalled! Completely restart Discord." -ForegroundColor Green
}
