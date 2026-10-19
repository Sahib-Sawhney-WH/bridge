# Starts the release build once and checks it stays up and opens its data folder. Windows PowerShell 5.1.
# Uses a fresh temp BRIDGE_HOME, so no update address is set and Bridge makes no network calls of its own.
param(
    [string]$Exe = (Join-Path (Split-Path -Parent $PSScriptRoot) 'src-tauri\target\release\bridge.exe'),
    [int]$Seconds = 10
)
$ErrorActionPreference = 'Stop'

if (-not (Test-Path $Exe)) { throw "No release build at $Exe. Run pnpm release first." }

$data = Join-Path ([IO.Path]::GetTempPath()) ("bridge-smoke-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $data | Out-Null
$previous = $env:BRIDGE_HOME
$env:BRIDGE_HOME = $data
$proc = $null
try {
    $proc = Start-Process -FilePath $Exe -PassThru
    Start-Sleep -Seconds $Seconds
    if ($proc.HasExited) { throw "The release build exited early (exit code $($proc.ExitCode))." }
    if (-not (Test-Path (Join-Path $data 'history.db'))) { throw "The release build didn't create history.db." }
    Write-Output "Release build started and created history.db."
} finally {
    if ($proc -and -not $proc.HasExited) { Stop-Process -Id $proc.Id -Force }
    $env:BRIDGE_HOME = $previous
    Remove-Item -Path $data -Recurse -Force -ErrorAction SilentlyContinue
}
