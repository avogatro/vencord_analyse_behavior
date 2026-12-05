param(
    [string]$VencordPath = $(if ($env:VENCORD_PATH) { $env:VENCORD_PATH } else { "C:\dev\Vencord" }),
    [switch]$Build
)

$ErrorActionPreference = "Stop"

$SourceDir = Join-Path $PSScriptRoot "plugin"
if (-not (Test-Path $SourceDir)) {
    Write-Error "Plugin source directory not found: $SourceDir"
}

if (-not (Test-Path (Join-Path $VencordPath "src"))) {
    Write-Error "Vencord repo not found at '$VencordPath'. Clone it first or pass -VencordPath <path-to-Vencord> (or set `$env:VENCORD_PATH)."
}

$UserPluginsDir = Join-Path $VencordPath "src\userplugins"
$TargetDir = Join-Path $UserPluginsDir "analyseBehavior"

if (-not (Test-Path $UserPluginsDir)) {
    New-Item -ItemType Directory -Path $UserPluginsDir -Force | Out-Null
}

if (Test-Path $TargetDir) {
    Remove-Item -Path $TargetDir -Recurse -Force
}

Copy-Item -Path $SourceDir -Destination $TargetDir -Recurse -Force
Write-Host "Copied plugin files to: $TargetDir" -ForegroundColor Green

if ($Build) {
    Push-Location $VencordPath
    try {
        Write-Host "Running pnpm build..." -ForegroundColor Cyan
        pnpm build
        if ($LASTEXITCODE -ne 0) {
            throw "pnpm build failed with exit code $LASTEXITCODE"
        }
        Write-Host "Build succeeded! Restart Discord (Ctrl+R) or run 'pnpm inject' if not yet injected." -ForegroundColor Green
    }
    finally {
        Pop-Location
    }
}
else {
    Write-Host ""
    Write-Host "Next steps:" -ForegroundColor Yellow
    Write-Host "  cd `"$VencordPath`""
    Write-Host "  pnpm build"
    Write-Host "  pnpm inject   (only needed the first time)"
}
