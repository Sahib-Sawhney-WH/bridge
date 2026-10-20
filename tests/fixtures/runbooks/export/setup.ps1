# Set up a team environment
# Creates a sandbox, finds the group's members and adds each one.
# Exported from Bridge. Sign in first (az login / pac auth create).
param(
    [Parameter(Mandatory)][string]$name,
    [Parameter(Mandatory)][string]$group
)
$ErrorActionPreference = 'Stop'
# Assert-RbValue stops before a value that cmd (az.cmd, pac.cmd) would run or change, or that would read as a flag.
function Assert-RbValue([string]$At, [string]$What, [string]$Value, [switch]$NoFlag) {
    if ($env:OS -eq 'Windows_NT' -or $IsWindows) {
        $bad = @($Value.ToCharArray() | Where-Object { "&|<>^%`"!()`r`n".Contains([string]$_) } | Select-Object -Unique | ForEach-Object {
            if ($_ -eq "`n") { 'a line break' } elseif ($_ -eq "`r") { 'a carriage return' } else { [string]$_ }
        })
        if ($bad.Count -gt 0) { [Console]::Error.Write("${At}: $What contains $($bad -join ' '), which cmd would run or change.`n"); exit 1 }
        $standard = $PSVersionTable.PSVersion.Major -ge 7 -and (Test-Path variable:PSNativeCommandArgumentPassing) -and $PSNativeCommandArgumentPassing -eq 'Standard'
        if (-not $standard -and $Value -match '\s' -and $Value.EndsWith('\')) {
            [Console]::Error.Write("${At}: $What contains a space and ends in \, which PowerShell would pass to cmd wrongly.`n"); exit 1
        }
    }
    if ($NoFlag -and $Value.StartsWith('-') -and $Value -notmatch '^-[0-9]+(\.[0-9]+)?$') {
        [Console]::Error.Write("${At}: a value for $What starts with '-' and would read as a flag.`n"); exit 1
    }
}
# Get-RbField reads one field of a command's JSON result (-List: the field of every row).
function Get-RbField([object[]]$Lines, [string]$At, [string[]]$Path, [switch]$List, [switch]$NoFlag) {
    $f = $Path -join '.'
    $text = (@($Lines) | ForEach-Object { "$_" }) -join "`n"
    $m = [regex]::Match($text, '(?m)^[ \t]*[\[{]')
    $data = if ($m.Success) { $text.Substring($m.Index) | ConvertFrom-Json } else { $null }
    # Windows PowerShell 5.1 returns a JSON array as one object, 7 enumerates it: @() evens them out.
    $rows = @(if ($null -ne $data) { $data })
    if (-not $List -and $rows.Count -gt 1) { [Console]::Error.Write("${At}: expected one $f, found $($rows.Count).`n"); exit 1 }
    $values = @(foreach ($row in $rows) {
        $v = $row
        foreach ($seg in $Path) {
            # Own keys, matched case-sensitively, as the app reads them.
            $p = if ($v -is [System.Management.Automation.PSCustomObject]) { @($v.PSObject.Properties | Where-Object { $_.Name -ceq $seg })[0] }
            $v = if ($p) { $p.Value } else { $null }
        }
        if ($null -ne $v -and -not ($v -is [string] -and $v -eq '')) { ,$v }
    })
    foreach ($v in $values) {
        if ($v -is [System.Management.Automation.PSCustomObject] -or $v -is [System.Array]) { [Console]::Error.Write("${At}: $f is not a single value.`n"); exit 1 }
    }
    $items = @(foreach ($v in $values) {
        if ($v -is [bool]) { if ($v) { 'true' } else { 'false' } } else { [string]::Format([Globalization.CultureInfo]::InvariantCulture, '{0}', $v) }
    })
    if ($List) {
        $items = @($items | ForEach-Object { $_ -split "`n" } | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
        if ($items.Count -eq 0) { [Console]::Error.Write("${At}: found no $f values.`n"); exit 1 }
        foreach ($item in $items) { Assert-RbValue -At $At -What $f -Value $item -NoFlag:$NoFlag }
        return ,$items
    }
    if ($items.Count -eq 0) { [Console]::Error.Write("${At}: expected one $f, found none.`n"); exit 1 }
    Assert-RbValue -At $At -What $f -Value $items[0] -NoFlag:$NoFlag
    return $items[0]
}
$rb_status = 0

# Step 1: Create the environment
$rb_out = pac admin create --name $name --type Sandbox --json
if ($LASTEXITCODE -ne 0) { throw 'Step 1 failed: Create the environment' }
$rb_out | Out-Host
$env = Get-RbField -Lines $rb_out -At 'Step 1' -Path @('EnvironmentId') -NoFlag

# Step 2: List the group's members
$rb_out = az ad group member list --group $group -o json
if ($LASTEXITCODE -ne 0) { throw 'Step 2 failed: List the group''s members' }
$rb_out | Out-Host
$members = Get-RbField -Lines $rb_out -At 'Step 2' -Path @('userPrincipalName') -List -NoFlag

# Step 3: Add each team member
foreach ($rb_item in @($members | ForEach-Object { "$_" -split "`n" } | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })) { Assert-RbValue -At 'Step 3' -What 'members' -Value $rb_item -NoFlag }
$rb_failed = @(); $rb_total = 0
foreach ($rb_item in @($members | ForEach-Object { "$_" -split "`n" } | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })) {
    $rb_total++
    try {
        pac admin assign-user --environment $env --user $rb_item --role 'Basic User'
        if ($LASTEXITCODE -ne 0) { $rb_failed += $rb_item }
    } catch { $rb_failed += $rb_item }
}
if ($rb_failed.Count -gt 0) {
    [Console]::Error.Write("Step 3: $($rb_failed.Count) of $rb_total items failed:`n")
    [Console]::Error.Write(($rb_failed -join "`n") + "`n")
    $rb_status = 1
}

exit $rb_status
