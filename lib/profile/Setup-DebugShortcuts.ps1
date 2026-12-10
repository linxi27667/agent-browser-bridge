<#
.SYNOPSIS
    Provision, audit, or repair standardized Edge/Chrome Debug desktop shortcuts.

.DESCRIPTION
    Reads the single source of truth from launch-profiles.json via LaunchProfileSpec.ps1.
    Safe to run from any terminal (including isolated Agent desktops), because it only
    creates or audits .lnk shortcut files and never spawns a browser process.
#>
[CmdletBinding()]
param(
    [ValidateSet('Edge', 'Chrome', 'All')]
    [string]$Browser = 'Edge',
    [ValidatePattern('^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$')]
    [string]$Scene = 'default',
    [ValidateRange(0, 65535)]
    [int]$Port = 0,
    [string]$ProfileRoot = '',
    [string]$ExecutablePath = '',
    [string]$DesktopDir = '',
    [switch]$CheckOnly,
    [switch]$Force,
    [switch]$Json
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'LaunchProfileSpec.ps1')

if ($Browser -eq 'All') {
    if ($Port -gt 0 -or -not [string]::IsNullOrWhiteSpace($ProfileRoot) -or -not [string]::IsNullOrWhiteSpace($ExecutablePath)) {
        throw 'Cannot specify -Port, -ProfileRoot, or -ExecutablePath when -Browser is All.'
    }
}
if ($Port -gt 0 -and $Port -lt 1024) {
    throw 'Port must be between 1024 and 65535.'
}

if ([string]::IsNullOrWhiteSpace($DesktopDir)) {
    $DesktopDir = [Environment]::GetFolderPath('Desktop')
}
$DesktopDir = [System.IO.Path]::GetFullPath($DesktopDir)

$targetBrowsers = if ($Browser -eq 'All') { @('Edge', 'Chrome') } else { @($Browser) }
$results = New-Object System.Collections.Generic.List[object]
$hasMissing = $false
$hasDrifted = $false

foreach ($b in $targetBrowsers) {
    $defaults = Resolve-DebugProfileDefaults -Browser $b -Scene $Scene -Port $Port -ProfileRoot $ProfileRoot
    $exePath = Resolve-DebugBrowserExecutable -Browser $b -ExecutablePath $ExecutablePath
    $shortcutPath = Join-Path $DesktopDir $defaults.ShortcutName
    $expectedArgs = Build-DebugBrowserArguments -Port $defaults.Port -ProfileRoot $defaults.ProfileRoot -BindAddress $defaults.BindAddress -AsString

    $audit = Get-ShortcutCompliance `
        -ShortcutPath $shortcutPath `
        -ExpectedExecutablePath $exePath `
        -Port $defaults.Port `
        -ProfileRoot $defaults.ProfileRoot `
        -BindAddress $defaults.BindAddress

    if ($CheckOnly) {
        if ($audit.Status -eq 'missing') { $hasMissing = $true }
        if ($audit.Status -eq 'drifted') { $hasDrifted = $true }
        $results.Add([PSCustomObject]@{
            browser             = $b
            scene               = $Scene
            shortcutPath        = $shortcutPath
            exists              = $audit.Exists
            matchesSpec         = $audit.MatchesSpec
            status              = $audit.Status
            action              = 'check-only'
            port                = $defaults.Port
            profileRoot         = $defaults.ProfileRoot
            targetPath          = $audit.TargetPath
            arguments           = $audit.Arguments
            expectedArguments   = $expectedArgs
            missingFlags        = @($audit.MissingFlags)
            forbiddenFlagsFound = @($audit.ForbiddenFlagsFound)
            targetMismatch      = $audit.TargetMismatch
        })
        continue
    }

    if ($audit.Exists -and $audit.MatchesSpec) {
        $results.Add([PSCustomObject]@{
            browser             = $b
            scene               = $Scene
            shortcutPath        = $shortcutPath
            exists              = $true
            matchesSpec         = $true
            status              = 'up-to-date'
            action              = 'unchanged'
            port                = $defaults.Port
            profileRoot         = $defaults.ProfileRoot
            targetPath          = $audit.TargetPath
            arguments           = $audit.Arguments
            expectedArguments   = $expectedArgs
            missingFlags        = @()
            forbiddenFlagsFound = @()
            targetMismatch      = $false
        })
        continue
    }

    if ($audit.Exists -and (-not $audit.MatchesSpec) -and (-not $Force)) {
        $hasDrifted = $true
        $results.Add([PSCustomObject]@{
            browser             = $b
            scene               = $Scene
            shortcutPath        = $shortcutPath
            exists              = $true
            matchesSpec         = $false
            status              = 'drifted'
            action              = 'skipped-drifted'
            port                = $defaults.Port
            profileRoot         = $defaults.ProfileRoot
            targetPath          = $audit.TargetPath
            arguments           = $audit.Arguments
            expectedArguments   = $expectedArgs
            missingFlags        = @($audit.MissingFlags)
            forbiddenFlagsFound = @($audit.ForbiddenFlagsFound)
            targetMismatch      = $audit.TargetMismatch
        })
        continue
    }

    if (-not (Test-Path -LiteralPath $DesktopDir)) {
        New-Item -ItemType Directory -Path $DesktopDir -Force | Out-Null
    }

    $shell = New-Object -ComObject WScript.Shell
    $sc = $shell.CreateShortcut($shortcutPath)
    $existingIcon = [string]$sc.IconLocation
    $sc.TargetPath = $exePath
    $sc.Arguments = $expectedArgs
    $sc.WorkingDirectory = Split-Path -Parent $exePath
    $sc.WindowStyle = 1
    $sc.Description = $defaults.Description
    if ($audit.Exists -and (-not [string]::IsNullOrWhiteSpace($existingIcon)) -and ($existingIcon -ne ',0') -and ($existingIcon -ne ',')) {
        $sc.IconLocation = $existingIcon
    } else {
        $sc.IconLocation = "$exePath,0"
    }
    $sc.Save()

    $verify = Get-ShortcutCompliance `
        -ShortcutPath $shortcutPath `
        -ExpectedExecutablePath $exePath `
        -Port $defaults.Port `
        -ProfileRoot $defaults.ProfileRoot `
        -BindAddress $defaults.BindAddress

    if (-not $verify.MatchesSpec) {
        throw "Shortcut verification failed after write: $shortcutPath"
    }

    $actionName = if ($audit.Exists) { 'repaired' } else { 'created' }
    $results.Add([PSCustomObject]@{
        browser             = $b
        scene               = $Scene
        shortcutPath        = $shortcutPath
        exists              = $true
        matchesSpec         = $true
        status              = 'up-to-date'
        action              = $actionName
        port                = $defaults.Port
        profileRoot         = $defaults.ProfileRoot
        targetPath          = $verify.TargetPath
        arguments           = $verify.Arguments
        expectedArguments   = $expectedArgs
        missingFlags        = @()
        forbiddenFlagsFound = @()
        targetMismatch      = $false
    })
}

$exitCode = 0
if ($hasDrifted) {
    $exitCode = 3
} elseif ($hasMissing) {
    $exitCode = 2
}

$resultArray = @($results.ToArray())
$overallOk = ($exitCode -eq 0)

if ($Json) {
    $payload = @{
        ok         = $overallOk
        checkOnly  = [bool]$CheckOnly
        desktopDir = $DesktopDir
        items      = $resultArray
    }
    Write-Output ($payload | ConvertTo-Json -Compress -Depth 6)
    exit $exitCode
}

foreach ($item in $resultArray) {
    Write-Host "[$($item.browser)] $($item.shortcutPath) -> status=$($item.status), action=$($item.action)"
    if ($item.missingFlags.Count -gt 0) {
        Write-Host "  missing: $($item.missingFlags -join ' ')"
    }
    if ($item.forbiddenFlagsFound.Count -gt 0) {
        Write-Host "  forbidden: $($item.forbiddenFlagsFound -join ' ')"
    }
    if ($item.action -eq 'skipped-drifted') {
        Write-Host "  hint: re-run with -Force to repair drifted shortcut."
    }
}
exit $exitCode
