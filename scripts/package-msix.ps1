# Builds Bridge_<version>_x64.msix from the release build. Windows PowerShell 5.1.
param(
    [ValidateSet('none', 'signtool', 'trusted-signing')][string]$SignMode = 'none',
    [string]$Configuration = 'release'
)
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$tauri = Join-Path $root 'src-tauri'
$conf = Get-Content (Join-Path $tauri 'tauri.conf.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ($conf.version -notmatch '^\d+\.\d+\.\d+$') {
    throw "MSIX packaging requires a three-part numeric version (major.minor.patch), got '$($conf.version)'."
}
$version = "$($conf.version).0"

$kits = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
function Find-SdkTool([string]$name) {
    $found = Get-ChildItem -Path (Join-Path $kits "*\x64\$name") -ErrorAction SilentlyContinue |
        Where-Object { (Split-Path (Split-Path $_.DirectoryName -Parent) -Leaf) -match '^\d+(\.\d+){1,3}$' } |
        Sort-Object { [version](Split-Path (Split-Path $_.DirectoryName -Parent) -Leaf) } -Descending |
        Select-Object -First 1
    if (-not $found) { throw 'Install the Windows 10/11 SDK to build the MSIX.' }
    $found.FullName
}
$makeAppx = Find-SdkTool 'MakeAppx.exe'
$signtool = $null
if ($SignMode -eq 'signtool') { $signtool = Find-SdkTool 'signtool.exe' }

$target = Join-Path $tauri "target\$Configuration"
$layout = Join-Path $target 'msix-layout'
if (Test-Path $layout) { Remove-Item $layout -Recurse -Force }
New-Item -ItemType Directory -Path $layout | Out-Null

Copy-Item (Join-Path $target 'bridge.exe') $layout
# Mirrors bundle.resources in tauri.conf.json.
$resources = @{
    'src-tauri\resources\catalog' = 'catalog'
    'src-tauri\scripts'           = 'scripts'
    'catalog\overlays'            = 'overlays'
    'resolvers'                   = 'resolvers'
}
foreach ($src in $resources.Keys) {
    Copy-Item (Join-Path $root $src) (Join-Path $layout $resources[$src]) -Recurse
}

$assets = Join-Path $layout 'Assets'
New-Item -ItemType Directory -Path $assets | Out-Null
foreach ($icon in 'StoreLogo.png', 'Square44x44Logo.png', 'Square150x150Logo.png') {
    Copy-Item (Join-Path $tauri "icons\$icon") $assets
}

function Get-Env([string]$name) { $v = [Environment]::GetEnvironmentVariable($name); if ($null -eq $v) { '' } else { $v.Trim() } }
function Require-Env([string]$name) {
    $v = Get-Env $name
    if ([string]::IsNullOrWhiteSpace($v)) { throw "Missing required environment variable $name for SignMode '$SignMode'." }
    $v
}
$publisher = Get-Env 'BRIDGE_MSIX_PUBLISHER'
if ($SignMode -ne 'none') {
    $publisher = Require-Env 'BRIDGE_MSIX_PUBLISHER'
} elseif ([string]::IsNullOrWhiteSpace($publisher)) {
    $publisher = 'CN=Bridge Dev'
}
$manifest = Get-Content (Join-Path $root 'packaging\msix\AppxManifest.xml') -Raw -Encoding UTF8
$manifest = $manifest.Replace('{{VERSION}}', [Security.SecurityElement]::Escape($version)).Replace('{{PUBLISHER}}', [Security.SecurityElement]::Escape($publisher))
[IO.File]::WriteAllText((Join-Path $layout 'AppxManifest.xml'), $manifest, (New-Object Text.UTF8Encoding($false)))

$outDir = Join-Path $target 'bundle\msix'
New-Item -ItemType Directory -Path $outDir -Force | Out-Null
$msix = Join-Path $outDir "Bridge_${version}_x64.msix"
& $makeAppx pack /o /d $layout /p $msix
if ($LASTEXITCODE -ne 0) { throw "MakeAppx failed with exit code $LASTEXITCODE." }

switch ($SignMode) {
    'signtool' {
        $thumbprint = Require-Env 'BRIDGE_CERT_THUMBPRINT'
        $ts = Get-Env 'BRIDGE_TIMESTAMP_URL'
        if ([string]::IsNullOrWhiteSpace($ts)) { $ts = 'http://timestamp.digicert.com' }
        & $signtool sign /fd sha256 /sha1 $thumbprint /tr $ts /td sha256 $msix
        if ($LASTEXITCODE -ne 0) { throw "signtool failed with exit code $LASTEXITCODE." }
    }
    'trusted-signing' {
        $endpoint = Require-Env 'BRIDGE_TS_ENDPOINT'
        $account = Require-Env 'BRIDGE_TS_ACCOUNT'
        $profile = Require-Env 'BRIDGE_TS_PROFILE'
        # artifact-signing-cli reads AZURE_CLIENT_ID/SECRET/TENANT_ID itself.
        & artifact-signing-cli -e $endpoint -a $account -c $profile -d Bridge $msix
        if ($LASTEXITCODE -ne 0) { throw "artifact-signing-cli failed with exit code $LASTEXITCODE." }
    }
}
Write-Host "MSIX: $msix"
