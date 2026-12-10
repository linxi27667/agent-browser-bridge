# AgentBrowserBridge - Single Source of Truth for Debug Browser Launch Parameters and Shortcut Compliance
# Compatible with PowerShell 7 (pwsh) and Windows PowerShell 5.1.

function Get-DebugLaunchSpec {
    [CmdletBinding()]
    param()

    $specPath = Join-Path $PSScriptRoot 'launch-profiles.json'
    if (-not (Test-Path -LiteralPath $specPath -PathType Leaf)) {
        throw "Launch profile spec not found: $specPath"
    }
    return (Get-Content -LiteralPath $specPath -Raw -Encoding UTF8 | ConvertFrom-Json)
}

function Assert-NotDailyBrowserProfile {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [string]$ProfileRoot
    )

    $resolved = [System.IO.Path]::GetFullPath($ProfileRoot)
    $dailyProfiles = @(
        [System.IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\User Data')),
        [System.IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data'))
    )
    $separator = [System.IO.Path]::DirectorySeparatorChar
    foreach ($dailyProfile in $dailyProfiles) {
        $dailyPrefix = $dailyProfile.TrimEnd($separator) + $separator
        $isDaily = $resolved.Equals($dailyProfile, [System.StringComparison]::OrdinalIgnoreCase) -or
            $resolved.StartsWith($dailyPrefix, [System.StringComparison]::OrdinalIgnoreCase)
        if ($isDaily) {
            throw '不能把日常浏览器配置目录用作桥接目录。请使用独立目录。'
        }
    }
    return $resolved
}

function Resolve-DebugBrowserExecutable {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [ValidateSet('Edge', 'Chrome')]
        [string]$Browser,
        [string]$ExecutablePath = ''
    )

    $pf86 = [System.Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
    if (-not $ExecutablePath) {
        if ($Browser -eq 'Edge') {
            $candidates = @(
                "$pf86\Microsoft\Edge\Application\msedge.exe",
                "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
                "$env:LOCALAPPDATA\Microsoft\Edge\Application\msedge.exe"
            )
        } else {
            $candidates = @(
                "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
                "$pf86\Google\Chrome\Application\chrome.exe",
                "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
            )
        }
        $ExecutablePath = $candidates | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -First 1
    }
    if (-not $ExecutablePath -or -not (Test-Path -LiteralPath $ExecutablePath -PathType Leaf)) {
        throw "未找到 $Browser。请安装浏览器，或通过 -ExecutablePath 指定其程序路径。"
    }
    return [System.IO.Path]::GetFullPath($ExecutablePath)
}

function Resolve-DebugProfileDefaults {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [ValidateSet('Edge', 'Chrome')]
        [string]$Browser,
        [string]$Scene = 'default',
        [int]$Port = 0,
        [string]$ProfileRoot = ''
    )

    $spec = Get-DebugLaunchSpec
    $browserSpec = $spec.browsers.$Browser
    if ($null -eq $browserSpec) {
        throw "No launch spec defined for browser: $Browser"
    }

    $resolvedPort = $Port
    if ($resolvedPort -eq 0) {
        $resolvedPort = [int]$browserSpec.defaultPort
    }

    $prefix = if ($spec.profileDirPrefix) { [string]$spec.profileDirPrefix } else { 'AgentBrowserBridge\profiles' }
    $resolvedProfile = $ProfileRoot
    if ([string]::IsNullOrWhiteSpace($resolvedProfile)) {
        $configuredDefault = [string]$browserSpec.defaultProfileRoot
        if ((-not [string]::IsNullOrWhiteSpace($configuredDefault)) -and (($Scene -ieq 'default') -or (-not [bool]$browserSpec.isolateNamedScenes))) {
            $resolvedProfile = $configuredDefault
        } else {
            $resolvedProfile = Join-Path $env:LOCALAPPDATA ($prefix + '\' + $Browser + '-' + $Scene)
        }
    }
    $resolvedProfile = Assert-NotDailyBrowserProfile -ProfileRoot $resolvedProfile

    return [PSCustomObject]@{
        Browser               = $Browser
        Scene                 = $Scene
        Port                  = $resolvedPort
        ProfileRoot           = $resolvedProfile
        BindAddress           = [string]$spec.bindAddress
        ShortcutName          = [string]$browserSpec.shortcutName
        Description           = [string]$browserSpec.description
        CommonFlags           = @($spec.commonFlags)
        ForbiddenDefaultFlags = @($spec.forbiddenDefaultFlags)
    }
}

function Build-DebugBrowserArguments {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [int]$Port,
        [Parameter(Mandatory)]
        [string]$ProfileRoot,
        [string]$BindAddress = '',
        [string]$Url = '',
        [switch]$AsString
    )

    $spec = Get-DebugLaunchSpec
    if ([string]::IsNullOrWhiteSpace($BindAddress)) {
        $BindAddress = [string]$spec.bindAddress
    }

    $quote = [char]34
    $argsList = New-Object System.Collections.Generic.List[string]
    $argsList.Add("--remote-debugging-address=$BindAddress")
    $argsList.Add("--remote-debugging-port=$Port")
    $argsList.Add(('--user-data-dir=' + $quote + $ProfileRoot + $quote))
    foreach ($flag in @($spec.commonFlags)) {
        if (-not [string]::IsNullOrWhiteSpace([string]$flag)) {
            $argsList.Add([string]$flag)
        }
    }
    if (-not [string]::IsNullOrWhiteSpace($Url)) {
        $argsList.Add(($quote + $Url + $quote))
    }

    if ($AsString) {
        return ($argsList.ToArray() -join ' ')
    }
    return @($argsList.ToArray())
}

function Format-DebugLaunchCommandLine {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [string]$ExecutablePath,
        [Parameter(Mandatory)]
        [int]$Port,
        [Parameter(Mandatory)]
        [string]$ProfileRoot,
        [string]$BindAddress = '',
        [string]$Url = ''
    )

    $quote = [char]34
    $argString = Build-DebugBrowserArguments -Port $Port -ProfileRoot $ProfileRoot -BindAddress $BindAddress -Url $Url -AsString
    return ($quote + $ExecutablePath + $quote + ' ' + $argString)
}

function Split-DebugCommandTokens {
    [CmdletBinding()]
    param(
        [AllowEmptyString()]
        [string]$CommandLine = ''
    )

    if ([string]::IsNullOrWhiteSpace($CommandLine)) {
        return @()
    }

    $tokens = New-Object System.Collections.Generic.List[string]
    $sb = New-Object System.Text.StringBuilder
    $inQuotes = $false

    for ($i = 0; $i -lt $CommandLine.Length; $i++) {
        $ch = $CommandLine[$i]
        if ($ch -eq [char]34) {
            $inQuotes = -not $inQuotes
        } elseif ([char]::IsWhiteSpace($ch) -and (-not $inQuotes)) {
            if ($sb.Length -gt 0) {
                $tokens.Add($sb.ToString())
                [void]$sb.Clear()
            }
        } else {
            [void]$sb.Append($ch)
        }
    }
    if ($sb.Length -gt 0) {
        $tokens.Add($sb.ToString())
    }
    return @($tokens.ToArray())
}

function Get-ShortcutCompliance {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [string]$ShortcutPath,
        [Parameter(Mandatory)]
        [string]$ExpectedExecutablePath,
        [Parameter(Mandatory)]
        [int]$Port,
        [Parameter(Mandatory)]
        [string]$ProfileRoot,
        [string]$BindAddress = ''
    )

    $spec = Get-DebugLaunchSpec
    if ([string]::IsNullOrWhiteSpace($BindAddress)) {
        $BindAddress = [string]$spec.bindAddress
    }

    if (-not (Test-Path -LiteralPath $ShortcutPath -PathType Leaf)) {
        return [PSCustomObject]@{
            Exists              = $false
            MatchesSpec         = $false
            Status              = 'missing'
            ShortcutPath        = $ShortcutPath
            TargetPath          = $null
            Arguments           = $null
            MissingFlags        = @()
            ForbiddenFlagsFound = @()
            TargetMismatch      = $false
        }
    }

    $shell = New-Object -ComObject WScript.Shell
    $sc = $shell.CreateShortcut($ShortcutPath)
    $targetPath = [string]$sc.TargetPath
    $rawArgs = [string]$sc.Arguments

    $targetMismatch = $true
    if (-not [string]::IsNullOrWhiteSpace($targetPath)) {
        try {
            $normTarget = [System.IO.Path]::GetFullPath($targetPath)
            $normExpected = [System.IO.Path]::GetFullPath($ExpectedExecutablePath)
            $targetMismatch = -not $normTarget.Equals($normExpected, [System.StringComparison]::OrdinalIgnoreCase)
        } catch {
            $targetMismatch = $true
        }
    }

    $tokens = @(Split-DebugCommandTokens -CommandLine $rawArgs | Where-Object {
        $_ -and ($_ -notlike '--source-shortcut-location=*')
    })

    $missing = New-Object System.Collections.Generic.List[string]
    $expectedAddrFlag = "--remote-debugging-address=$BindAddress"
    $expectedPortFlag = "--remote-debugging-port=$Port"

    if (-not ($tokens -contains $expectedAddrFlag)) {
        $missing.Add($expectedAddrFlag)
    }
    if (-not ($tokens -contains $expectedPortFlag)) {
        $missing.Add($expectedPortFlag)
    }

    $normExpectedProfile = [System.IO.Path]::GetFullPath($ProfileRoot).TrimEnd('\', '/')
    $userDataTokens = @($tokens | Where-Object { $_ -ilike '--user-data-dir=*' })
    $profileMatched = $false
    if ($userDataTokens.Count -eq 1) {
        $rawDir = $userDataTokens[0].Substring('--user-data-dir='.Length).Trim()
        if (-not [string]::IsNullOrWhiteSpace($rawDir)) {
            try {
                $normActualProfile = [System.IO.Path]::GetFullPath($rawDir).TrimEnd('\', '/')
                $profileMatched = $normActualProfile.Equals($normExpectedProfile, [System.StringComparison]::OrdinalIgnoreCase)
            } catch {
                $profileMatched = $false
            }
        }
    }
    if (-not $profileMatched) {
        $missing.Add("--user-data-dir=`"$normExpectedProfile`"")
    }

    foreach ($flag in @($spec.commonFlags)) {
        $f = [string]$flag
        if (-not ($tokens -contains $f)) {
            $missing.Add($f)
        }
    }

    $forbiddenFound = New-Object System.Collections.Generic.List[string]
    foreach ($forbidden in @($spec.forbiddenDefaultFlags)) {
        $fb = [string]$forbidden
        foreach ($tok in $tokens) {
            if ($tok.Equals($fb, [System.StringComparison]::OrdinalIgnoreCase) -or
                $tok.StartsWith(($fb + '='), [System.StringComparison]::OrdinalIgnoreCase)) {
                $forbiddenFound.Add($tok)
            }
        }
    }

    $missingArr = @($missing.ToArray())
    $forbiddenArr = @($forbiddenFound.ToArray())
    $matchesSpec = (-not $targetMismatch) -and ($missingArr.Count -eq 0) -and ($forbiddenArr.Count -eq 0)
    $status = if ($matchesSpec) { 'up-to-date' } else { 'drifted' }

    return [PSCustomObject]@{
        Exists              = $true
        MatchesSpec         = [bool]$matchesSpec
        Status              = $status
        ShortcutPath        = $ShortcutPath
        TargetPath          = $targetPath
        Arguments           = $rawArgs
        MissingFlags        = $missingArr
        ForbiddenFlagsFound = $forbiddenArr
        TargetMismatch      = [bool]$targetMismatch
    }
}
