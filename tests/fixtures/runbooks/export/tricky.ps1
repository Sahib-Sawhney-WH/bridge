# Tricky quoting
# Every hard case.
# Second line.
# Exported from Bridge. Sign in first (az login / pac auth create).
#Requires -Version 7.3
param(
    [string]$rg = 'rg with spaces',
    [Parameter(Mandatory)][string]$env
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandArgumentPassing = 'Standard'
$pw = $env:RB_PW
if (-not $pw) { $pw = [System.Net.NetworkCredential]::new('', (Read-Host -AsSecureString 'Admin password')).Password }

# Step 1: Spaces, quotes and dollars
az group show --name $rg --query '[?name==''it''''s'']."id"' --tags '$HOME' '`whoami`' '100%'
if ($LASTEXITCODE -ne 0) { throw 'Step 1 failed: Spaces, quotes and dollars' }

# Step 2: Newline, smart quotes and a leading dash
try { az tag create --tag-name 'line1
line2' --value '‘‘smart’’ “dq”' --x -leading ('--tags=env=' + $env) --empty '' } catch { Write-Warning $_ }

# Step 3: Set the admin's password
az vm user update --password $pw
if ($LASTEXITCODE -ne 0) { throw 'Step 3 failed: Set the admin''s password' }
